import { and, asc, eq, gt, inArray, isNotNull, isNull } from "drizzle-orm";
import { ulid } from "../core";
import {
  RUNNER_OFFLINE_BUDGET_MS,
  RunnerResultSchema,
  runnerCommandEnvelope,
  type RunnerResult,
} from "../runner-protocol";
import type { Q, Steps } from "./db";
import type { Execution, ExecutionAnswer } from "./executions";
import { executionJobKey } from "./jobs";
import { timeWithoutPawsSteps } from "./runner-lease";
import { runnerResultForCommandSteps } from "./runner-results";
import {
  deleteRunnerWorkGrantsSteps,
  endRunnerWorkSteps,
  finishRunnerWorkSteps,
  insertRunnerCommandSteps,
} from "./runner-work";
import { finishRunnerExecutionUsageSteps, runnerExecutionReceiptSteps } from "./runners";
import { markRunSteps } from "./runs";
import { stopTurnSteps, TURN_TIME_LIMIT } from "./turn-executions";

export const RUNNER_EXECUTION = "runner";

/* Invariant: Where the whole answer is. The execution holds only this, since an answer can be large. */
export type RunnerExecutionResult = { runId: string; generation: number; commandId: string };

/* Why: Paws ends the work itself at its limit. The command lives longer, so an answer that waited for Paws still counts. */
export const runnerCommandExpiry = (until: number) => until + RUNNER_OFFLINE_BUDGET_MS;

const CANCEL_MS = 65_000;

export function* executionRunnerWorkSteps(q: Q, executionId: string) {
  const { run, runnerCommand: c, runnerWork: w } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        runId: w.runId,
        itemId: run.itemId,
        runnerId: w.runnerId,
        workspaceId: w.workspaceId,
        generation: w.generation,
        commandId: w.commandId,
        leaseUntil: w.leaseUntil,
        endedAt: w.endedAt,
        sentAt: run.createdAt,
        expiresAt: c.expiresAt,
      })
      .from(w)
      .innerJoin(run, eq(run.id, w.runId))
      .innerJoin(c, eq(c.id, w.commandId))
      .where(eq(w.executionId, executionId)),
  );
  return row ?? null;
}

export function* runExecutionSteps(q: Q, runId: string): Steps<string | null> {
  const { runnerWork: w } = q.t;
  const row = yield* q.one(q.orm.select({ id: w.executionId }).from(w).where(eq(w.runId, runId)));
  return row?.id ?? null;
}

export function* openRunnerExecutionsSteps(q: Q, runnerId: string): Steps<string[]> {
  const { runnerWork: w } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: w.executionId })
      .from(w)
      .where(and(eq(w.runnerId, runnerId), isNull(w.endedAt), isNotNull(w.executionId)))
      .orderBy(asc(w.executionId)),
  );
  return rows.map(({ id }) => id!);
}

/* Invariant: Only a command that ran to its end is a result, whatever it found. Anything else has a reason. */
export function runnerAnswer(at: RunnerExecutionResult, result: RunnerResult): ExecutionAnswer {
  if (result.errorMessage) return { failed: result.errorMessage };
  if (result.timedOut) return { failed: "The command ran longer than allowed." };
  if (result.cancelled) return { failed: "The runner stopped the command." };
  if (result.authRequired) return { failed: "The agent has to sign in again." };
  if (result.handedOver) return { failed: "The work moved to another runner." };
  if (result.stopReason !== "end_turn" || !result.agentExited)
    return { failed: "The runner did not finish the command." };
  return { result: { runId: at.runId, generation: at.generation, commandId: at.commandId } };
}

const savedAnswer = (at: RunnerExecutionResult, saved: string) =>
  runnerAnswer(at, RunnerResultSchema.parse(JSON.parse(saved)));

function* purposeSteps(q: Q, executionId: string) {
  const { workExecution: w } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ itemId: w.itemId, purpose: w.purpose })
      .from(w)
      .where(eq(w.executionId, executionId)),
  );
  return row ?? null;
}

/* Invariant: Only a turn has work to save. A check or a review ends at once. */
export function* runnerExecutionStopSteps(q: Q, row: Execution, now: number): Steps<number | null> {
  if ((yield* purposeSteps(q, row.id))?.purpose !== "implement") return null;
  const work = yield* executionRunnerWorkSteps(q, row.id);
  return work && work.expiresAt > now ? yield* stopTurnSteps(q, work.runId, now) : null;
}

/* Invariant: An answer that Paws saved counts even when its deadline passed. Time in which no control plane was alive
 * is given back, up to the end of the command. A turn has its own limit and saves its work there.
 */
export function* runnerExecutionDueSteps(
  q: Q,
  row: Execution,
  now: number,
): Steps<{ later: number } | { stop: string } | ExecutionAnswer | null> {
  const work = yield* executionRunnerWorkSteps(q, row.id);
  if (!work) return null;
  const saved = yield* runnerResultForCommandSteps(q, work, work.commandId);
  if (saved !== null) return savedAnswer(work, saved);
  if ((yield* purposeSteps(q, row.id))?.purpose === "implement") return { stop: TURN_TIME_LIMIT };
  const without = yield* timeWithoutPawsSteps(q, work.sentAt, now);
  const later = Math.min(work.sentAt + row.limitMs + without, work.expiresAt);
  return later > now ? { later } : null;
}

/* Invariant: However the execution ends, its machine is told in the same transaction. Without an answer the runner gets
 * a cancel, and the slot stays taken until it confirms that nothing runs any more.
 */
export function* runnerExecutionOverSteps(q: Q, row: Execution, now: number): Steps<void> {
  const work = yield* executionRunnerWorkSteps(q, row.id);
  const own = yield* purposeSteps(q, row.id);
  if (work) {
    const { runId, generation, runnerId } = work;
    const saved = yield* runnerResultForCommandSteps(q, work, work.commandId);
    /* Invariant: The item's own job still takes the answer of a turn in, and the run goes on with the next turn. So the
     * row on the machine, the run and its costs are that job's to close.
     */
    const turn = own?.purpose === "implement";
    if (saved !== null && turn) return;
    if (saved !== null) yield* finishRunnerWorkSteps(q, runId, generation, now);
    else if (work.endedAt === null) {
      const expiresAt = Math.max(work.leaseUntil, now) + CANCEL_MS;
      const cancel = { id: ulid(now), runnerId, runId, generation, expiresAt };
      yield* insertRunnerCommandSteps(q, {
        ...cancel,
        kind: "cancel",
        envelope: runnerCommandEnvelope({
          ...cancel,
          type: "cancel",
          workspaceId: work.workspaceId,
          issuedAt: now,
        }),
      });
      yield* endRunnerWorkSteps(q, runId, generation, now);
    }
    yield* deleteRunnerWorkGrantsSteps(q, runId);
    if (!turn) yield* closeCommandRunSteps(q, work, saved, now);
  }
  if (own) yield* pullWaitingForwardSteps(q, own.itemId, now);
}

function* closeCommandRunSteps(
  q: Q,
  work: RunnerExecutionResult & { runnerId: string },
  saved: string | null,
  now: number,
): Steps<void> {
  const { runId, commandId, runnerId } = work;
  yield* markRunSteps(q, runId, saved === null ? "lost" : "ended", now);
  if ((yield* runnerExecutionReceiptSteps(q, commandId, runnerId))?.endedAt !== null) return;
  yield* finishRunnerExecutionUsageSteps(q, {
    commandId,
    endedAt: now,
    outcome:
      saved === null ? "cancelled" : "failed" in savedAnswer(work, saved) ? "error" : "success",
    resolvedModel: null,
    outputBytes: 0,
    resetsAt: null,
  });
}

/* Why: The next command of the item waits for the slot that this end may free. */
function* pullWaitingForwardSteps(q: Q, itemId: string, now: number): Steps<void> {
  const { execution: e, job, workExecution: w } = q.t;
  const waiting = yield* q.all(
    q.orm
      .select({ id: e.id })
      .from(e)
      .innerJoin(w, eq(w.executionId, e.id))
      .where(and(eq(w.itemId, itemId), eq(e.state, "waiting"))),
  );
  if (!waiting.length) return;
  const keys = waiting.map(({ id }) => executionJobKey(id));
  const parked = and(inArray(job.jobKey, keys), eq(job.status, "pending"), gt(job.runAt, now));
  const free = yield* q.all(
    q.orm.select({ id: job.id }).from(job).where(parked).for("update", { skipLocked: true }),
  );
  if (!free.length) return;
  const ids = free.map(({ id }) => id);
  yield* q.exec(q.orm.update(job).set({ runAt: now }).where(inArray(job.id, ids)));
}
