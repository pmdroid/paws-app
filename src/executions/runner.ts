import { ulid, RunnerCapacityWait, repositoryIdOf } from "../core";
import {
  availableRunnerIdentitySteps,
  closeoutWaitSteps,
  dedicatedCheckRunnerSteps,
  emitJobReady,
  DEDICATED_CHECK_RUNNER_REQUIRED,
  getRunSteps,
  getWorkItemRepositorySteps,
  getWorkItemSteps,
  insertRunnerExecutionUsageSteps,
  insertRunSteps,
  itemHasCommandAwaySteps,
  latestItemIssueVmSteps,
  lockWorkRelationsSteps,
  runHoldsItemSteps,
  runnerCommandExpiry,
  wakeCloseoutSteps,
  workExecutionSteps,
  type Db,
  type Execution,
  type ExecutionOutcome,
  type Q,
  type RunnerExecutionResult,
  type Steps,
  type TestNeed,
} from "../db";
import type { RunnerArtifactStore } from "../runner-artifacts";
import type { RunnerCommand, RunnerResult } from "../runner-protocol";
import type { RunnerResults } from "../runner-results";
import { RunnerTeardownPending, type RunnerWork } from "../runner-work";
import { Refused, type ExecutionKind, type SendExecution } from "./work";

type WorkCommand = Extract<RunnerCommand, { type: "run" | "checks" | "review" }>;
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
};

type CheckInputs = Pick<Extract<RunnerCommand, { type: "checks" }>, "inputFiles" | "secrets">;

type Sending = {
  execution: Execution;
  ask: RunnerAsk;
  sender: Pick<RunnerWork, "assignSteps">;
  send: SendExecution;
  to: { commandId: string; runId: string };
  inputs?: CheckInputs;
  chosen?: string;
};

const full = (error: unknown) =>
  error instanceof RunnerCapacityWait || error instanceof RunnerTeardownPending;

const OTHER_COMMAND = "Another command of this work runs.";
const BUSY_MS = 10_000;
const RUN_KINDS = { check: "recheck", review: "review", implement: "implement" } as const;

export function createRunnerKind(options: {
  store: Db;
  /* Why: The runner services can still be starting when the first execution is due. */
  work(): Promise<Pick<RunnerWork, "assignSteps"> | null | undefined>;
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
  now?: () => number;
}): ExecutionKind {
  const now = options.now ?? Date.now;
  const later = (reason: string) => ({ later: now() + BUSY_MS, reason });
  return {
    async ended(execution) {
      if (await options.store.run((q) => wakeCloseoutSteps(q, execution.id, now())))
        emitJobReady(options.store);
    },
    /* Invariant: The command, its row and `away` are one transaction. A crash before it sends nothing, and after it the
     * answer finds the execution without this control plane.
     */
    async run(execution, signal, send) {
      const ask = execution.input as RunnerAsk;
      const sender = await options.work();
      if (!sender) return later("This control plane has no runners.");
      const to = { commandId: ulid(now()), runId: crypto.randomUUID() };
      const sending = { execution, ask, sender, send, to };
      try {
        if (ask.room) return await sendRoomy(sending, ask.room.need, signal);
        return await options.store.transaction((q) => sendSteps(q, sending));
      } catch (error) {
        if (error instanceof RunnerTeardownPending)
          return later("The runner still stops the last command.");
        if (error instanceof RunnerCapacityWait) return later("The runner is busy.");
        throw error;
      }
    },
  };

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
    const line = wait!.message;
    await store.transaction((q) =>
      closeoutWaitSteps(q, itemId, { reason: "task_runner", line }, now(), "task"),
    );
    return later(line);
  }

  function* sendSteps(
    q: Q,
    { execution, ask, sender, send, to, inputs = {}, chosen = ask.runnerId }: Sending,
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
    const runnerId = chosen ?? (yield* latestItemIssueVmSteps(q, itemId))?.runnerId ?? null;
    const own = runnerId !== null && (yield* dedicatedCheckRunnerSteps(q, itemId, runnerId));
    if (runnerId === null || (!own && !ask.room))
      throw new Refused(DEDICATED_CHECK_RUNNER_REQUIRED);
    if (!own && inputs.secrets) throw new Refused("Run secrets require an isolated issue VM.");
    if (yield* itemHasCommandAwaySteps(q, itemId)) return later(OTHER_COMMAND);
    const until = at + execution.limitMs;
    yield* send(q, { dispatchId: to.commandId, until });
    const asking = item.currentRunId ? yield* getRunSteps(q, item.currentRunId) : null;
    const agent = "profile" in ask.command ? ask.command.profile : null;
    const run = yield* insertRunSteps(q, {
      id: to.runId,
      itemId,
      kind: RUN_KINDS[work.purpose],
      agent: agent?.agent ?? asking?.agent,
      now: at,
    });
    const command = {
      ...ask.command,
      ...inputs,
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
    yield* sender.assignSteps(q, command, false, undefined, until, execution.id);
    yield* insertRunnerExecutionUsageSteps(q, {
      commandId: to.commandId,
      runnerId,
      ownerUserId: (yield* availableRunnerIdentitySteps(q, runnerId))!.userId,
      itemId,
      runId: run.id,
      agent: agent?.agent ?? null,
      model: agent?.model ?? null,
      role: work.purpose === "review" ? "reviewer" : "implementer",
      purpose: "work",
      startedAt: at,
      placementReason: null,
    });
    yield* closeoutWaitSteps(q, itemId, null, at, "task");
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
