import { ulid, RunnerCapacityWait, repositoryIdOf } from "../core";
import {
  availableRunnerIdentitySteps,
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
  type RunnerExecutionResult,
} from "../db";
import type { RunnerArtifactStore } from "../runner-artifacts";
import type { RunnerCommand, RunnerResult } from "../runner-protocol";
import type { RunnerResults } from "../runner-results";
import { RunnerTeardownPending, type RunnerWork } from "../runner-work";
import { Refused, type ExecutionKind } from "./work";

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
};

const BUSY_MS = 10_000;
const RUN_KINDS = { check: "recheck", review: "review", implement: "implement" } as const;

export function createRunnerKind(options: {
  store: Db;
  /* Why: The runner services can still be starting when the first execution is due. */
  work(): Promise<Pick<RunnerWork, "assignSteps"> | null | undefined>;
  now?: () => number;
}): ExecutionKind {
  const now = options.now ?? Date.now;
  return {
    async ended(execution) {
      if (await options.store.run((q) => wakeCloseoutSteps(q, execution.id, now())))
        emitJobReady(options.store);
    },
    /* Invariant: The command, its row and `away` are one transaction. A crash before it sends nothing, and after it the
     * answer finds the execution without this control plane.
     */
    async run(execution, _signal, send) {
      const ask = execution.input as RunnerAsk;
      const later = (reason: string) => ({ later: now() + BUSY_MS, reason });
      const sender = await options.work();
      if (!sender) return later("This control plane has no runners.");
      try {
        return await options.store.transaction(function* (q) {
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
          const runnerId =
            ask.runnerId ?? (yield* latestItemIssueVmSteps(q, itemId))?.runnerId ?? null;
          if (runnerId === null || !(yield* dedicatedCheckRunnerSteps(q, itemId, runnerId)))
            throw new Refused(DEDICATED_CHECK_RUNNER_REQUIRED);
          if (yield* itemHasCommandAwaySteps(q, itemId))
            return later("Another command of this work runs.");
          const commandId = ulid(at);
          const until = at + execution.limitMs;
          yield* send(q, { dispatchId: commandId, until });
          const asking = item.currentRunId ? yield* getRunSteps(q, item.currentRunId) : null;
          const agent = "profile" in ask.command ? ask.command.profile : null;
          const run = yield* insertRunSteps(q, {
            itemId,
            kind: RUN_KINDS[work.purpose],
            agent: agent?.agent ?? asking?.agent,
            now: at,
          });
          const command = {
            ...ask.command,
            repository: { ...ask.command.repository, id: repositoryIdOf(repository) },
            id: commandId,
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
            commandId,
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
          return "away" as const;
        });
      } catch (error) {
        if (error instanceof RunnerTeardownPending)
          return later("The runner still stops the last command.");
        if (error instanceof RunnerCapacityWait) return later("The runner is busy.");
        throw error;
      }
    },
  };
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
