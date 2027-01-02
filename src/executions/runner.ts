import {
  repositoryIdOf,
  RunnerCapacityWait,
  RunnerModelUnavailable,
  RunnerSetupRequired,
  ulid,
} from "../core";
import {
  availableRunnerIdentitySteps,
  closeoutWaitSteps,
  dedicatedCheckRunnerSteps,
  executionRunnerWorkSteps,
  emitJobReady,
  DEDICATED_CHECK_RUNNER_REQUIRED,
  getRunSteps,
  getWorkItemRepositorySteps,
  getWorkItemSteps,
  hasLiveIssueVm,
  insertRunnerExecutionUsageSteps,
  insertRunSteps,
  itemHasCommandAwaySteps,
  latestItemIssueVmSteps,
  lockWorkRelationsSteps,
  runHoldsItemSteps,
  runnerEventPageSteps,
  runnerCommandExpiry,
  wakeWaitingJobSteps,
  workExecutionSteps,
  type Db,
  type Execution,
  type ExecutionOutcome,
  type Q,
  type RunnerExecutionResult,
  type Steps,
  type TestNeed,
  type WorkExecution,
} from "../db";
import type { RunnerArtifactStore } from "../runner-artifacts";
import {
  PlacementRaceError,
  type PlacementAccount,
  type RunnerPlacement,
} from "../runner-placement";
import type { RunnerCommand, RunnerResult } from "../runner-protocol";
import type { RunnerResults } from "../runner-results";
import { RunnerTeardownPending, type RunnerWork } from "../runner-work";
import { commandAccount, commandProfile } from "./agent-command";
import { createAgentPlaces } from "./agent-places";
import { issueVmWaitLine, machineWaitLine, workMachineSteps } from "./machine-wait";
import { UsageLimitPause } from "./usage-limit";
import { Refused, type ExecutionKind, type SendExecution } from "./work";

type WorkCommand = Extract<RunnerCommand, { type: "run" | "checks" | "review" }>;
type AgentCommand = Exclude<WorkCommand, { type: "checks" }>;
type SetBySending =
  | "id"
  | "runnerId"
  | "workspaceId"
  | "issuedAt"
  | "expiresAt"
  | "runId"
  | "itemId"
  | "generation"
  | "repository";
type Asked<C extends WorkCommand> = C extends WorkCommand
  ? Omit<C, SetBySending> & { repository: Omit<C["repository"], "id"> }
  : never;

/* Invariant: The input of an execution of the kind `runner`: the command, without what only sending can know. */
export type RunnerAsk = {
  command: Asked<WorkCommand>;
  /* Why: The next command of a check can need what the last one left on that machine. */
  runnerId?: string;
  /* Invariant: Set for the checks of the repository. They run on any machine with room for this test. Every other check
   * needs a machine of its own.
   */
  room?: { need: TestNeed | null };
  /* Invariant: Only for a command with a profile. Where the turn may not go again, and the earlier number and why. */
  turn?: {
    provider?: string;
    /* Why: Runners and account bindings on which an earlier number failed. */
    exclude?: string[];
    /* Invariant: The turn starts at `startAt`, and `tries` counts the errors before it. A usage limit is no error. */
    after?: { execution: string; reason: string; tries?: number; startAt?: number };
  };
  /* Why: What the asker needs to read the answer, as it was when it asked. */
  kept?: unknown;
};

type CheckInputs = Pick<Extract<RunnerCommand, { type: "checks" }>, "inputFiles" | "secrets">;

export type TurnInputs = Partial<Pick<AgentCommand, "prompt" | "inputFiles" | "promptContext">>;

type Sending = {
  execution: Execution;
  ask: RunnerAsk;
  sender: Pick<RunnerWork, "assignSteps">;
  send: SendExecution;
  to: { commandId: string; runId: string };
  inputs?: CheckInputs & TurnInputs;
  chosen?: string;
  account?: PlacementAccount;
};

const full = (error: unknown) =>
  error instanceof RunnerCapacityWait || error instanceof RunnerTeardownPending;

const OTHER_COMMAND = "Another command of this work runs.";
const BUSY_MS = 10_000;
const roleOf = (purpose: WorkExecution["purpose"]) =>
  purpose === "review" ? ("reviewer" as const) : ("implementer" as const);
const RUN_KINDS = { check: "recheck", review: "review", implement: "implement" } as const;

export function createRunnerKind(options: {
  store: Db;
  /* Why: The runner services can still be starting when the first execution is due. */
  work(): Promise<Pick<RunnerWork, "assignSteps"> | null | undefined>;
  /* Why: Chooses the runner and the account of an agent's turn, and admits its model in the transaction that sends it. */
  placement?: RunnerPlacement;
  /* Why: The machine and the secrets for the checks of a repository are only known when they are sent. */
  repositoryChecks?: {
    place(itemId: string, need: TestNeed | null, signal: AbortSignal): Promise<string[]>;
    /* Security: The values go to the machine sealed, and never into the execution. */
    inputs(
      itemId: string,
      to: { commandId: string; runId: string },
      signal: AbortSignal,
    ): Promise<CheckInputs>;
  };
  /* Invariant: Wakes the VM of the work, or makes a new one when it is gone. Gives what the work waits for, or null when
   * it gets no VM.
   */
  issueVm?(itemId: string): Promise<string | null>;
  /* Why: Files and a long prompt travel beside the command, under its id. */
  turnInputs?(
    turn: { itemId: string; purpose: WorkExecution["purpose"]; prompt: string },
    to: { commandId: string; runId: string },
    signal: AbortSignal,
  ): Promise<TurnInputs>;
  /* Invariant: Called in the transaction that saves why a command waits, and with null in the one that sends it. */
  waits?(q: Q, itemId: string, line: string | null, now: number): Steps<void>;
  now?: () => number;
}): ExecutionKind {
  const now = options.now ?? Date.now;
  const places = createAgentPlaces({ store: options.store, placement: options.placement, now });
  const later = (reason: string) => ({ later: now() + BUSY_MS, reason });
  function* waitSteps(q: Q, itemId: string, line: string | null, resetsAt: number | null = null) {
    yield* options.waits?.(q, itemId, line, now()) ?? [];
    const wait =
      line === null
        ? null
        : resetsAt === null
          ? { reason: "task_runner" as const, line }
          : { reason: "quota_cooldown" as const, line, deadlineAt: resetsAt };
    yield* closeoutWaitSteps(q, itemId, wait, now(), "task");
  }
  return {
    async ended(execution) {
      if (await options.store.run((q) => wakeWaitingJobSteps(q, execution.id, now())))
        emitJobReady(options.store);
    },
    /* Invariant: The command, its row and `away` are one transaction. A crash before it sends nothing, and after it the
     * answer finds the execution without this control plane.
     */
    async run(execution, signal, send) {
      const ask = execution.input as RunnerAsk;
      const { startAt = 0, reason = "" } = ask.turn?.after ?? {};
      if (startAt > now()) return { later: startAt, reason };
      const sender = await options.work();
      if (!sender) return later("This control plane has no runners.");
      const to = { commandId: ulid(now()), runId: crypto.randomUUID() };
      const sending = { execution, ask, sender, send, to };
      try {
        if (ask.room) return await sendRoomy(sending, ask.room.need, signal);
        if ("profile" in ask.command) return await sendTurn(sending, ask.command, signal);
        return await sendCheck(sending);
      } catch (error) {
        if (error instanceof RunnerTeardownPending)
          return later("The runner still stops the last command.");
        if (error instanceof RunnerCapacityWait) return later("The runner is busy.");
        throw error;
      }
    },
  };

  async function sendCheck(sending: Sending): Promise<ExecutionOutcome> {
    const { store } = options;
    const itemId = await store.run(function* (q) {
      const work = yield* workExecutionSteps(q, sending.execution.id);
      // Why: What an earlier command of the check left is on that machine only, so another VM is no use.
      if (!work || sending.ask.runnerId) return null;
      const vm = yield* latestItemIssueVmSteps(q, work.itemId);
      return !hasLiveIssueVm(vm) || issueVmWaitLine(vm) !== null ? work.itemId : null;
    });
    const line = itemId === null ? null : await options.issueVm?.(itemId);
    return store.transaction(function* (q) {
      if (itemId === null || !line) return yield* sendSteps(q, sending);
      yield* waitSteps(q, itemId, line);
      return later(line);
    });
  }

  async function sendRoomy(sending: Sending, need: TestNeed | null, signal: AbortSignal) {
    const { store, repositoryChecks: checks } = options;
    const work = await store.run((q) => workExecutionSteps(q, sending.execution.id));
    if (!checks || !work) throw new Refused("Nothing here can run the checks of a repository.");
    const { itemId } = work;
    if (await store.run((q) => itemHasCommandAwaySteps(q, itemId))) return later(OTHER_COMMAND);
    let wait: Error | undefined;
    try {
      const runnerIds = await checks.place(itemId, need, signal);
      const inputs = await checks.inputs(itemId, sending.to, signal);
      for (const chosen of runnerIds)
        try {
          return await store.transaction((q) => sendSteps(q, { ...sending, inputs, chosen }));
        } catch (error) {
          if (!full(error)) throw error;
          wait = new RunnerCapacityWait([chosen]);
        }
    } catch (error) {
      if (!(error instanceof RunnerCapacityWait)) throw error;
      wait = error;
    }
    const { message } = wait!;
    return store.transaction(function* (q) {
      const line = machineWaitLine(yield* workMachineSteps(q, itemId), now()) ?? message;
      yield* waitSteps(q, itemId, line);
      return later(line);
    });
  }

  async function sendTurn(
    sending: Sending,
    { profile, prompt }: Pick<AgentCommand, "profile" | "prompt">,
    signal: AbortSignal,
  ): Promise<ExecutionOutcome> {
    const { store } = options;
    const work = await store.run((q) => workExecutionSteps(q, sending.execution.id));
    if (!work) throw new Refused("This execution belongs to no work.");
    const { itemId } = work;
    if (await store.run((q) => itemHasCommandAwaySteps(q, itemId))) return later(OTHER_COMMAND);
    const { provider, exclude = [] } = sending.ask.turn ?? {};
    let wait: { later: number; reason: string } | undefined;
    let resetsAt: number | null = null;
    try {
      const offers = await places.withRoom({
        ...{ itemId, role: roleOf(work.purpose), purpose: "work", signal },
        profile: { ...profile, ...(provider ? { provider } : {}) },
        excludeRunnerIds: exclude,
        ...(sending.ask.runnerId ? { preferRunnerId: sending.ask.runnerId } : {}),
      });
      const turn = { itemId, purpose: work.purpose, prompt };
      const inputs = await options.turnInputs?.(turn, sending.to, signal);
      for (const { id, account } of offers)
        try {
          return await store.transaction((q) =>
            sendSteps(q, { ...sending, inputs, chosen: id, account }),
          );
        } catch (error) {
          if (!full(error) && !(error instanceof PlacementRaceError)) throw error;
          wait = later((full(error) ? new RunnerCapacityWait([id]) : (error as Error)).message);
        }
    } catch (error) {
      if (error instanceof UsageLimitPause) {
        resetsAt = error.resumeAt;
        wait = { later: resetsAt, reason: error.message };
      } else if (error instanceof RunnerModelUnavailable || error instanceof RunnerSetupRequired)
        throw new Refused(error.message, { cause: error });
      else if (error instanceof RunnerCapacityWait)
        wait = {
          later: now() + Math.max(BUSY_MS, error.holdMs ?? BUSY_MS),
          reason: error.message,
        };
      else throw error;
    }
    await store.transaction((q) => waitSteps(q, itemId, wait!.reason, resetsAt));
    return wait!;
  }

  function* sendSteps(
    q: Q,
    { execution, ask, sender, send, to, inputs = {}, account, chosen = ask.runnerId }: Sending,
  ): Steps<ExecutionOutcome> {
    const at = now();
    const work = yield* workExecutionSteps(q, execution.id);
    if (!work) throw new Refused("This execution belongs to no work.");
    const { itemId } = work;
    yield* lockWorkRelationsSteps(q, execution.workspaceId);
    const item = yield* getWorkItemSteps(q, itemId, true);
    if (!item || !(yield* runHoldsItemSteps(q, item, "", execution.id)))
      throw new Refused("The work was stopped or has another commit now.");
    const repository = yield* getWorkItemRepositorySteps(q, itemId);
    if (!repository) throw new Refused("The work has no repository.");
    const vm = yield* latestItemIssueVmSteps(q, itemId);
    const runnerId = chosen ?? vm?.runnerId ?? null;
    const own = runnerId !== null && (yield* dedicatedCheckRunnerSteps(q, itemId, runnerId));
    const profile = "profile" in ask.command ? ask.command.profile : null;
    if (!ask.room && !profile) {
      const machine = yield* workMachineSteps(q, itemId);
      const comesBack = chosen === undefined || chosen === vm?.runnerId;
      const line =
        (comesBack ? issueVmWaitLine(vm) : null) ??
        (machine?.id === runnerId ? machineWaitLine(machine, at) : null);
      if (line !== null) {
        yield* waitSteps(q, itemId, line);
        return later(line);
      }
    }
    if (runnerId === null || (!own && !ask.room && !profile))
      throw new Refused(DEDICATED_CHECK_RUNNER_REQUIRED, { code: "no_issue_vm" });
    if (!own && inputs.secrets) throw new Refused("Run secrets require an isolated issue VM.");
    if (yield* itemHasCommandAwaySteps(q, itemId)) return later(OTHER_COMMAND);
    const until = at + execution.limitMs;
    yield* send(q, { dispatchId: to.commandId, until });
    const asking = item.currentRunId ? yield* getRunSteps(q, item.currentRunId) : null;
    const run = yield* insertRunSteps(q, {
      id: to.runId,
      itemId,
      kind: RUN_KINDS[work.purpose],
      agent: profile?.agent ?? asking?.agent,
      now: at,
    });
    const command = {
      ...ask.command,
      ...inputs,
      ...(profile ? { profile: commandProfile(profile), ...commandAccount(account, profile) } : {}),
      repository: { ...ask.command.repository, id: repositoryIdOf(repository) },
      id: to.commandId,
      runnerId,
      workspaceId: execution.workspaceId,
      issuedAt: at,
      expiresAt: runnerCommandExpiry(until),
      runId: run.id,
      itemId,
      generation: 1,
    } as WorkCommand;
    const admitted = profile && options.placement;
    yield* sender.assignSteps(
      q,
      command,
      false,
      admitted
        ? function* (tx) {
            const { provider } = ask.turn ?? {};
            yield* admitted.startedSteps(tx, {
              ...{ commandId: to.commandId, runnerId, itemId, runId: run.id, startedAt: at },
              ...{ role: roleOf(work.purpose), purpose: "work" },
              profile: { ...profile, ...(provider ? { provider } : {}) },
              ...(account ? { account } : {}),
            });
          }
        : undefined,
      until,
      execution.id,
    );
    if (!admitted)
      yield* insertRunnerExecutionUsageSteps(q, {
        commandId: to.commandId,
        runnerId,
        ownerUserId: (yield* availableRunnerIdentitySteps(q, runnerId))!.userId,
        itemId,
        runId: run.id,
        agent: profile?.agent ?? null,
        model: profile?.model ?? null,
        role: roleOf(work.purpose),
        purpose: "work",
        startedAt: at,
        placementReason: null,
      });
    yield* waitSteps(q, itemId, null);
    return "away" as const;
  }
}

export type RunnerCommandResult = RunnerResult & {
  checkRunnerId: string;
  checkToolOutput?: Blob;
};

/* Invariant: Reads the whole answer of an execution that is done, also after its work on the runner is over. */
export async function readRunnerCommand(
  store: Db,
  services: {
    results: Pick<RunnerResults, "saved">;
    artifacts?: Pick<RunnerArtifactStore, "read">;
  },
  at: RunnerExecutionResult,
): Promise<RunnerCommandResult> {
  const { runnerId, result } = await services.results.saved(at);
  const output = result.toolReport?.output;
  const file = output && (await services.artifacts?.read(at.runId, at.commandId, output));
  if (output && !file) throw new Error("The check tool output artifact is missing.");
  return { ...result, checkRunnerId: runnerId, ...(file ? { checkToolOutput: file.bytes } : {}) };
}

/* Why: An agent that was refused a tool can stop without an answer. Then this is what a person has to know. */
export async function readRefusedTool(
  store: Db,
  work: Pick<RunnerWork, "openEventSteps">,
  execution: Pick<Execution, "id">,
): Promise<{ tool: string; reason: string } | null> {
  return store.run(function* (q) {
    const at = yield* executionRunnerWorkSteps(q, execution.id);
    if (!at) return null;
    let refused: { tool: string; reason: string } | null = null;
    for (let after = 0; ;) {
      const page = yield* runnerEventPageSteps(q, at, after);
      for (const row of page) {
        after = row.sequence;
        const event = yield* work.openEventSteps(q, row);
        if (event.type !== "permission" || event.permission.decision !== "deny") continue;
        const { name, title, kind, reason } = event.permission;
        refused = { tool: name || title || kind || "a tool", reason };
      }
      if (page.length === 0) return refused;
    }
  });
}
