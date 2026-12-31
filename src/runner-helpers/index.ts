import { storableJson } from "../core";
import { jsonResponse, readBoundedJson } from "../webhook-body";
import {
  agentFacts,
  ownAgent,
  acknowledgeRunnerHelperSteps,
  answerExecutionSteps,
  emitJobReady,
  endRunnerHelperSteps,
  getLinearSessionSteps,
  insertRunnerHelperSteps,
  latestModelCatalogRowSteps,
  linearSessionClientIdSteps,
  lockExecutionSteps,
  recordCommandAccountSteps,
  recordAgentUsageSteps,
  runnerHelperAvailabilitySteps,
  runnerHelperResultMatchesSteps,
  runnerHelperRowSteps,
  runnerHostVersionSteps,
  storeRunnerHelperResultSteps,
  unacknowledgedRunnerHelpersSteps,
  usableRunnerSteps,
  workspaceSessionIdsSteps,
  type Q,
  type Steps,
  type ExecutionAnswer,
  type RunnerHelperRow,
  type UsableRunner,
  type Db,
} from "../db";
import { journalCaught } from "../journal";
import { incrementCounter } from "../metrics";
import { z } from "zod";
import {
  RunnerCommandSchema,
  RunnerHealthResultSchema,
  catalogModelId,
  RunnerHelperResultSchema,
  RUNNER_RESULT_BODY_LIMIT,
  redactAgentText,
  runnerHelperLifetime,
  runnerLookLifetime,
  type RunnerLook,
  runnerReleaseAtLeast,
  runnerAccountEchoed,
  runnerCommandEnvelope,
  savedRunnerCommand,
  withRejectedFields,
  type RunnerCommand,
  type RunnerHelperResult,
  type RunnerAccount,
  type RunnerProfile,
  type RunnerCommandEnvelope,
} from "../runner-protocol";
import { runnerRequestUnavailable } from "../runner-work";

type HelperCommand = Extract<RunnerCommand, { type: "helper" }>;
type HelperDispatch = {
  runnerId: string;
  sessionId: string;
  purpose: "conversation";
  profile: RunnerProfile;
  prompt: string;
  account?: RunnerAccount;
  conversation: NonNullable<HelperCommand["conversation"]>;
};
/* Invariant: A job for an execution. It belongs to no session, and ends with its execution. */
export type LookDispatch = {
  runnerId: string;
  executionId: string;
  profile: RunnerProfile;
  prompt: string;
  account: RunnerAccount;
  look: RunnerLook;
};

/* Why: The first runner release that knows the job. */
export const LOOK_RELEASE = [0, 1, 157] as const;
const REASON_LENGTH = 500;
const LATE = "The execution went on without this answer";

function lookAnswer(result: RunnerHelperResult): ExecutionAnswer {
  const usage = { questions: 0, tokens: result.usage?.tokens?.total ?? result.tokens ?? 0 };
  /* Security: Everyone who may see the run can read it, and the agent decides what stands in it. */
  if (result.look && !result.errorMessage) return { result: withoutKeys(result.look), usage };
  const reason = result.errorMessage ?? "The agent ended without an answer.";
  return { failed: redactAgentText(reason).slice(0, REASON_LENGTH) };
}

const withoutKeys = (value: unknown): unknown =>
  JSON.parse(
    JSON.stringify(value, (_key, entry: unknown) =>
      typeof entry === "string" ? redactAgentText(entry) : entry,
    ),
  );

export class HelperFencedError extends Error {
  override readonly name = "HelperFencedError";
}
export class RunnerHelperBusyError extends Error {
  override readonly name = "RunnerHelperBusyError";
  constructor(readonly heldRunnerId?: string) {
    super("Runner is busy");
  }
}

export function createRunnerHelpers(options: {
  store: Db;
  now?: () => number;
  credentials?: (
    runnerId: string,
    envelopes: RunnerCommandEnvelope[],
  ) => Promise<RunnerCommandEnvelope[]>;
}) {
  const { store } = options;
  const now = options.now ?? Date.now;
  function* identitySteps(q: Q, runnerId: string) {
    return identified(yield* usableRunnerSteps(q, runnerId));
  }
  function* scopeSteps(q: Q, runnerId: string, sessionId: string, generation: number) {
    const runner = yield* identitySteps(q, runnerId);
    const session = yield* getLinearSessionSteps(q, sessionId);
    const clientId = yield* linearSessionClientIdSteps(q, sessionId);
    if (
      !session ||
      session.stoppedAt !== null ||
      session.generation !== generation ||
      !clientId ||
      !(yield* workspaceSessionIdsSteps(q, runner.workspaceId, runner.userId, clientId)).includes(
        sessionId,
      )
    )
      throw new HelperFencedError("Linear helper session authority changed");
    return runner;
  }
  function* currentSteps(q: Q, id: string, runnerId?: string, over = false) {
    const saved = yield* runnerHelperRowSteps(q, id);
    const { row, command, envelope } = assigned(saved, id, runnerId, over);

    const runner =
      command.purpose === "conversation"
        ? yield* scopeSteps(q, row.runnerId, command.sessionId!, command.sessionGeneration!)
        : yield* identitySteps(q, row.runnerId);
    return { row: unchangedIdentity(runner, row), command, envelope };
  }
  function assigned(row: RunnerHelperRow | null, id: string, runnerId?: string, over = false) {
    if (
      !row ||
      (runnerId !== undefined && row.runnerId !== runnerId) ||
      (row.endedAt !== null) !== over
    )
      throw new HelperFencedError("Runner helper assignment is unavailable");
    const saved = savedRunnerCommand(row.envelope);
    const command = RunnerCommandSchema.parse(saved);
    if (
      command.type !== "helper" ||
      !ownAgent(store, command.profile.agent) ||
      command.id !== id ||
      command.runnerId !== row.runnerId ||
      command.workspaceId !== row.workspaceId ||
      command.issuedAt > now() ||
      (command.expiresAt <= now() && !over)
    )
      throw new HelperFencedError("Runner helper command is obsolete");
    return { row, command, envelope: { payload: saved as RunnerCommand } };
  }
  function* familyAliasSteps(q: Q, runnerId: string, profile: RunnerProfile) {
    const modelFamily = agentFacts(q, profile.agent)?.modelFamily;
    if (!modelFamily || !profile.model) return undefined;
    const catalog = yield* latestModelCatalogRowSteps(q, runnerId, profile.agent);
    let parsed: unknown = null;
    try {
      parsed = catalog && JSON.parse(catalog.resultJson);
    } catch (caught) {
      journalCaught(caught, "helpers.dispatch.catalog", null);
    }
    const models = RunnerHealthResultSchema.safeParse(parsed).data?.models;
    const alias = models ? catalogModelId(profile.model, models, modelFamily) : undefined;
    return alias === profile.model ? undefined : alias;
  }
  function* saveSteps(
    q: Q,
    runner: UsableRunner,
    input: Omit<HelperDispatch, "sessionId" | "purpose" | "conversation"> &
      Pick<HelperCommand, "purpose"> &
      Partial<HelperCommand>,
    lifetime: number,
    executionId?: string,
  ) {
    const model = yield* familyAliasSteps(q, input.runnerId, input.profile);
    const at = now();
    const command = RunnerCommandSchema.parse({
      ...input,
      ...(model ? { profile: { ...input.profile, model } } : {}),
      id: Bun.randomUUIDv7(),
      type: "helper",
      workspaceId: runner.workspaceId,
      issuedAt: at,
      expiresAt: at + lifetime,
    }) as HelperCommand;
    const envelope = runnerCommandEnvelope(command);
    /* Invariant: Validate the command first. Fencing and admission commit together, only on this
     * runner.
     */
    yield* recordCommandAccountSteps(q, command, at);
    yield* insertRunnerHelperSteps(q, {
      id: command.id,
      runnerId: command.runnerId,
      workspaceId: command.workspaceId,
      sessionId: command.sessionId ?? null,
      sessionGeneration: command.sessionGeneration ?? null,
      ...(executionId ? { executionId } : {}),
      runnerFence: runner.fence,
      envelope: JSON.stringify(envelope),
      expiresAt: command.expiresAt,
      purpose: command.purpose,
    });
    return { command, envelope };
  }
  function* dispatchLookSteps(q: Q, { executionId, ...input }: LookDispatch) {
    const runner = yield* identitySteps(q, input.runnerId);
    if (runner.status !== "active") throw new Error("Runner is not accepting helper work");
    const purpose = { ...input, purpose: "look" as const };
    return yield* saveSteps(
      q,
      runner,
      purpose,
      runnerLookLifetime(input.look.minutes),
      executionId,
    );
  }
  function* recordUsageSteps(q: Q, command: HelperCommand, parsed: RunnerHelperResult) {
    yield* recordAgentUsageSteps(q, incrementCounter, {
      runId: command.conversation?.runId ?? null,
      generation: null,
      commandId: command.id,
      itemId: command.conversation?.itemId ?? null,
      workspaceId: command.workspaceId,
      repository: command.look?.repository ?? null,
      agent: command.profile.agent,
      model: command.profile.model ?? null,
      identity: parsed.identity,
      ...(command.account?.route
        ? {
            route: {
              provider: command.account.route.provider,
              model: command.account.route.model,
            },
          }
        : {}),
      accountId: command.account?.accountId ?? null,
      observedAt: now(),
      agentLimits: parsed.agentLimits,
      ...(parsed.usage ? { usage: parsed.usage } : {}),
    });
  }
  /* Invariant: The answer, the end of the execution and the end of its VM are one transaction. Stop takes the same lock first, so only one of them counts. An answer after the end is refused, but what it cost is recorded. */
  function* submitLookSteps(
    q: Q,
    runnerId: string,
    executionId: string,
    parsed: RunnerHelperResult,
  ) {
    const execution = yield* lockExecutionSteps(q, executionId);
    const payload = JSON.stringify(parsed);
    const row = yield* runnerHelperRowSteps(q, parsed.commandId);
    if (
      row?.runnerId === runnerId &&
      (yield* runnerHelperResultMatchesSteps(q, parsed.commandId, payload))
    )
      return execution?.state === "cancelled" ? { refused: LATE } : { duplicate: true };
    const over = row !== null && row.endedAt !== null && row.result === null;
    const { command } = yield* currentSteps(q, parsed.commandId, runnerId, over);
    if (!runnerAccountEchoed(command, parsed))
      throw new Error("Runner helper result account does not match its command");
    if (parsed.look && parsed.look.commit !== command.look?.commit)
      throw new Error("Runner helper result commit does not match its command");
    yield* storeRunnerHelperResultSteps(q, parsed.commandId, payload);
    yield* recordUsageSteps(q, command, parsed);
    if (over) return { refused: LATE };
    const came = yield* answerExecutionSteps(q, executionId, command.id, lookAnswer(parsed), now());
    if (came !== "saved") throw new HelperFencedError(LATE);
    return { duplicate: false };
  }
  function* dispatchSteps(q: Q, input: HelperDispatch) {
    if (input.purpose !== "conversation")
      throw new HelperFencedError("Only conversation turns use runner helpers");
    const session = yield* getLinearSessionSteps(q, input.sessionId);
    if (!session) throw new HelperFencedError("Linear helper session is unavailable");
    const generation = session.generation;
    const runner = yield* scopeSteps(q, input.runnerId, input.sessionId, generation);
    if (runner.status !== "active") throw new Error("Runner is not accepting helper work");
    const availability = yield* runnerHelperAvailabilitySteps(q, input.runnerId, now(), true, true);
    if (!availability.available) throw new RunnerHelperBusyError();
    return yield* saveSteps(
      q,
      runner,
      { ...input, sessionGeneration: generation },
      runnerHelperLifetime(input.purpose),
    );
  }
  const api = {
    dispatchSteps,
    dispatchLookSteps,
    /* Invariant: Null when the runner didn't say yet which release it is. */
    *knowsLookSteps(q: Q, runnerId: string): Steps<boolean | null> {
      const version = yield* runnerHostVersionSteps(q, runnerId);
      return version === null ? null : runnerReleaseAtLeast(version, LOOK_RELEASE);
    },
    dispatch: (input: HelperDispatch) => store.transaction((q) => dispatchSteps(q, input)),
    commands(runnerId: string): Promise<RunnerCommandEnvelope[]> {
      return store.run(function* (q) {
        yield* identitySteps(q, runnerId);
        const result: RunnerCommandEnvelope[] = [];
        const ids = yield* unacknowledgedRunnerHelpersSteps(q, runnerId, now());
        for (const id of ids) {
          try {
            const held = yield* currentSteps(q, id, runnerId);
            if (["conversation", "look"].includes(held.command.purpose)) result.push(held.envelope);
          } catch (error) {
            if (!(error instanceof HelperFencedError)) throw error;
            journalCaught(error, "runner-helpers.commands.push", null);
          }
          if (result.length === 16) break;
        }
        return result;
      });
    },
    current: (id: string, runnerId?: string) => store.run((q) => currentSteps(q, id, runnerId)),
    async acknowledge(runnerId: string, id: string): Promise<void> {
      await store.transaction(function* (q) {
        yield* currentSteps(q, id, runnerId);
        yield* acknowledgeRunnerHelperSteps(q, id, now());
      });
    },
    async submit(runnerId: string, result: RunnerHelperResult) {
      const parsed = storableJson(RunnerHelperResultSchema.parse(result));
      const received = await store.transaction(function* (q) {
        const saved = yield* runnerHelperRowSteps(q, parsed.commandId);
        if (saved?.executionId)
          return yield* submitLookSteps(q, runnerId, saved.executionId, parsed);
        const { row, command } = yield* currentSteps(q, parsed.commandId, runnerId);
        if (!runnerAccountEchoed(command, parsed))
          throw new Error("Runner helper result account does not match its command");
        if (command.purpose !== "conversation") return { duplicate: row.result !== null };
        if (parsed.probe || parsed.look)
          throw new Error("Runner helper result probe does not match its command");
        const payload = JSON.stringify(parsed);
        if (
          row.result !== null ||
          !(yield* storeRunnerHelperResultSteps(q, parsed.commandId, payload))
        ) {
          if (!(yield* runnerHelperResultMatchesSteps(q, parsed.commandId, payload)))
            throw new Error("Runner helper result is immutable");
          return { duplicate: true };
        }
        yield* recordUsageSteps(q, command, parsed);
        return { duplicate: false };
      });
      emitJobReady(store);
      if ("refused" in received) throw new HelperFencedError(received.refused);
      return received;
    },
    async result(id: string): Promise<RunnerHelperResult | null> {
      const { row } = await store.run((q) => currentSteps(q, id));
      return row.result === null ? null : RunnerHelperResultSchema.parse(JSON.parse(row.result));
    },
    finishSteps(q: Q, id: string): Steps<void> {
      return endRunnerHelperSteps(q, id, now());
    },
    async finish(id: string): Promise<void> {
      await store.run((q) => endRunnerHelperSteps(q, id, now()));
    },
    async fetch(request: Request, runnerId: string): Promise<Response | null> {
      const path = new URL(request.url).pathname;
      try {
        if (path === "/v1/helper-commands" && request.method === "GET")
          return jsonResponse({
            commands: await (options.credentials ?? ((_, sent) => Promise.resolve(sent)))(
              runnerId,
              await api.commands(runnerId),
            ),
          });
        const match = /^\/v1\/helper-commands\/([^/]+)\/(ack|lease|result)$/.exec(path);
        if (!match || request.method !== "POST") return null;
        const id = z
          .string()
          .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/)
          .parse(decodeURIComponent(match[1]!));
        const input = await readBoundedJson(request, RUNNER_RESULT_BODY_LIMIT);
        if (match[2] === "result") {
          const result = RunnerHelperResultSchema.parse(input);
          if (result.commandId !== id) throw new Error("Runner helper result command changed");
          return jsonResponse(await api.submit(runnerId, result));
        }
        z.strictObject({}).parse(input);
        if (match[2] === "ack") {
          await api.acknowledge(runnerId, id);
          return jsonResponse({ ok: true });
        }
        return jsonResponse({ expiresAt: (await api.current(id, runnerId)).command.expiresAt });
      } catch (error) {
        journalCaught(error, "runner-helpers.fetch.json", null);
        if (error instanceof HelperFencedError)
          return jsonResponse({ error: "Runner helper is fenced.", code: "fenced" }, 409);
        if (runnerRequestUnavailable(error))
          return jsonResponse({ error: "Paws is busy. Retry the request." }, 503);
        const denied = jsonResponse({ error: "Runner helper request is denied or invalid." }, 403);
        return withRejectedFields(denied, error);
      }
    },
  };
  return api;
}

function identified(row: UsableRunner | null): UsableRunner {
  if (!row) throw new HelperFencedError("Runner helper identity is unavailable");
  return row;
}

function unchangedIdentity(runner: UsableRunner, row: RunnerHelperRow): RunnerHelperRow {
  if (runner.fence !== row.runnerFence || runner.workspaceId !== row.workspaceId)
    throw new HelperFencedError("Runner helper identity changed");
  return row;
}

export type RunnerHelpers = ReturnType<typeof createRunnerHelpers>;
