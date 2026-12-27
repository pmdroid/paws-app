import { evidenceModel } from "../core";
import { jsonResponse, readBoundedJson } from "../webhook-body";
import {
  acknowledgeRunnerHelperSteps,
  chooseAgentPackageSteps,
  endRunnerHelperSteps,
  getLinearSessionSteps,
  insertRunnerHelperSteps,
  latestModelCatalogRowSteps,
  linearSessionClientIdSteps,
  recordCommandAccountSteps,
  recordAgentUsageSteps,
  runnerHelperAvailabilitySteps,
  runnerHelperResultMatchesSteps,
  runnerHelperRowSteps,
  storeRunnerHelperResultSteps,
  unacknowledgedRunnerHelpersSteps,
  usableRunnerSteps,
  workspaceSessionIdsSteps,
  type Q,
  type Steps,
  type RunnerHelperRow,
  type UsableRunner,
  type Db,
} from "../db";
import { journalCaught } from "../journal";
import { incrementCounter } from "../metrics";
import type { KeyObject } from "node:crypto";
import { z } from "zod";
import {
  RunnerCommandSchema,
  StoredRunnerCommandSchema,
  RunnerHealthResultSchema,
  catalogModelId,
  RunnerHelperResultSchema,
  RUNNER_RESULT_BODY_LIMIT,
  runnerHelperLifetime,
  runnerAccountEchoed,
  signRunnerCommand,
  legacyAgent,
  withRejectedFields,
  type RunnerCommand,
  type RunnerHelperResult,
  type RunnerAccount,
  type RunnerProfile,
  type SignedRunnerCommand,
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
  keyId: string;
  privateKey: KeyObject;
  now?: () => number;
  credentials?: (
    runnerId: string,
    envelopes: SignedRunnerCommand[],
  ) => Promise<SignedRunnerCommand[]>;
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
  function* currentSteps(q: Q, id: string, runnerId?: string) {
    const { row, command, envelope } = assigned(yield* runnerHelperRowSteps(q, id), id, runnerId);

    const runner =
      command.purpose === "conversation"
        ? yield* scopeSteps(q, row.runnerId, command.sessionId, command.sessionGeneration)
        : yield* identitySteps(q, row.runnerId);
    return { row: unchangedIdentity(runner, row), command, envelope };
  }
  function assigned(row: RunnerHelperRow | null, id: string, runnerId?: string) {
    if (!row || (runnerId !== undefined && row.runnerId !== runnerId) || row.endedAt !== null)
      throw new HelperFencedError("Runner helper assignment is unavailable");
    const envelope = JSON.parse(row.envelope) as SignedRunnerCommand;
    const command = StoredRunnerCommandSchema.parse(
      JSON.parse(Buffer.from(envelope.payload, "base64url").toString("utf8")),
    );
    if (
      command.type !== "helper" ||
      !legacyAgent(command.profile.agent) ||
      command.profile.agent === "grok" ||
      command.id !== id ||
      command.runnerId !== row.runnerId ||
      command.workspaceId !== row.workspaceId ||
      command.issuedAt > now() ||
      command.expiresAt <= now()
    )
      throw new HelperFencedError("Runner helper command is obsolete");
    return { row, command, envelope };
  }
  function* claudeAliasSteps(q: Q, runnerId: string, profile: RunnerProfile) {
    if (profile.agent !== "claude" || !profile.model) return undefined;
    const catalog = yield* latestModelCatalogRowSteps(q, runnerId, profile.agent);
    let parsed: unknown = null;
    try {
      parsed = catalog && JSON.parse(catalog.resultJson);
    } catch (caught) {
      journalCaught(caught, "helpers.dispatch.catalog", null);
    }
    const models = RunnerHealthResultSchema.safeParse(parsed).data?.models;
    const alias = models ? catalogModelId(profile.model, models) : undefined;
    return alias === profile.model ? undefined : alias;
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
    const model = yield* claudeAliasSteps(q, input.runnerId, input.profile);
    const at = now();
    const command = RunnerCommandSchema.parse({
      ...input,
      ...(model ? { profile: { ...input.profile, model } } : {}),
      id: Bun.randomUUIDv7(),
      type: "helper",
      workspaceId: runner.workspaceId,
      sessionGeneration: generation,
      issuedAt: at,
      expiresAt: at + runnerHelperLifetime(input.purpose),
    }) as HelperCommand;
    const agentPackage = yield* chooseAgentPackageSteps(q, command, at);
    if (agentPackage) command.agentPackage = agentPackage;
    const envelope = signRunnerCommand({
      keyId: options.keyId,
      privateKey: options.privateKey,
      command,
    });
    /* Invariant: Validate and sign first. Fencing and admission commit together, only on this
     * runner.
     */
    yield* recordCommandAccountSteps(q, command, at);
    yield* insertRunnerHelperSteps(q, {
      id: command.id,
      runnerId: command.runnerId,
      workspaceId: command.workspaceId,
      sessionId: command.sessionId,
      sessionGeneration: command.sessionGeneration,
      runnerFence: runner.fence,
      envelope: JSON.stringify(envelope),
      expiresAt: command.expiresAt,
      purpose: command.purpose,
    });
    return { command, envelope };
  }
  const api = {
    dispatchSteps,
    dispatch: (input: HelperDispatch) => store.transaction((q) => dispatchSteps(q, input)),
    commands(runnerId: string): Promise<SignedRunnerCommand[]> {
      return store.run(function* (q) {
        yield* identitySteps(q, runnerId);
        const result: SignedRunnerCommand[] = [];
        const ids = yield* unacknowledgedRunnerHelpersSteps(q, runnerId, now());
        for (const id of ids) {
          try {
            const held = yield* currentSteps(q, id, runnerId);
            if (held.command.purpose === "conversation") result.push(held.envelope);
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
      const parsed = RunnerHelperResultSchema.parse(result);
      return store.transaction(function* (q) {
        const { row, command } = yield* currentSteps(q, parsed.commandId, runnerId);
        if (!runnerAccountEchoed(command, parsed))
          throw new Error("Runner helper result account does not match its command");
        if (command.purpose !== "conversation") return { duplicate: row.result !== null };
        if (parsed.probe) throw new Error("Runner helper result probe does not match its command");
        const payload = JSON.stringify(parsed);
        if (
          row.result !== null ||
          !(yield* storeRunnerHelperResultSteps(q, parsed.commandId, payload))
        ) {
          if (!(yield* runnerHelperResultMatchesSteps(q, parsed.commandId, payload)))
            throw new Error("Runner helper result is immutable");
          return { duplicate: true };
        }
        yield* recordAgentUsageSteps(q, incrementCounter, {
          runId: command.conversation?.runId ?? null,
          generation: null,
          commandId: command.id,
          itemId: command.conversation?.itemId ?? null,
          workspaceId: command.workspaceId,
          repository: null,
          agent: command.profile.agent,
          model: evidenceModel(parsed.identity, command.profile.model),
          accountId: command.account?.accountId ?? null,
          observedAt: now(),
          agentLimits: parsed.agentLimits,
          ...(parsed.usage ? { usage: parsed.usage } : {}),
        });
        return { duplicate: false };
      });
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
