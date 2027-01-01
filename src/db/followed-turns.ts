import { and, eq, gt, inArray, isNull, ne, sql } from "drizzle-orm";
import {
  isFailedCall,
  JOB_KIND,
  MAX_TRANSIENT_RETRIES,
  transientRetryDelayMs,
  TurnAway,
  type FollowedTurn,
  type PausedTurn,
} from "../core";
import { executionSteps, isOpenExecution, lockExecutionSteps, type Execution } from "./executions";
import type { Db, Q, Steps } from "./db";
import { applyWorkItemEventSteps, getWorkItemSteps, type WorkItemRecord } from "./items";
import { parkLeasedJobSteps, saveLeasedPayloadSteps, type Job } from "./jobs";
import { jsonField } from "./json-text";
import { getRunSteps, markRunSteps, releaseRunCapacitySteps } from "./runs";
import { itemTurnSteps, TURN_TIME_LIMIT, turnRunId } from "./turn-executions";
import { dropUsagePauseSteps, usagePauseSteps } from "./usage-pause";
import { workExecutionSteps } from "./work-executions";

/* Why: What an agent does all the time only shows on a page, so its steps are read together. */
const STEPS_TOGETHER_MS = 30_000;
const STEPS = ["activity", "plan", "permission", "checkpoint", "closeout"];
/* Why: The end of the turn wakes who waits for it, and its own job ends it in time. */
const STOPPING_LOOK_MS = 60_000;
/* Why: What the agent asks for meanwhile waits for this look. */
const FAILED_LOOK_MS = 60_000;
const TURN_JOBS = [JOB_KIND.start, JOB_KIND.resume];

const followers = (q: Q, itemId: string, states: Job["status"][]) =>
  and(
    inArray(q.t.job.queue, TURN_JOBS),
    inArray(q.t.job.status, states),
    eq(jsonField(q.t.job.payload, "itemId"), itemId),
    sql`${q.t.job.payload}->'follows' IS NOT NULL`,
  );

/* Invariant: A call that failed while Paws looked at a turn is made again at the next look, and the turn goes on. Only its
 * own time limit ends an open turn. Once it is over, Paws tries a few times to take its answer. Null when the error has
 * to end the turn.
 */
export async function lookAgain(
  store: Db,
  turn: FollowedTurn,
  error: unknown,
  now: number,
): Promise<TurnAway | null> {
  if (!isFailedCall(error)) return null;
  const failed = (turn.failed ?? 0) + 1;
  if (failed > MAX_TRANSIENT_RETRIES) {
    const row = await store.run((q) => executionSteps(q, turn.execution));
    if (!row || !isOpenExecution(row.state)) return null;
  }
  const delay = Math.min(transientRetryDelayMs(failed, error), FAILED_LOOK_MS);
  return new TurnAway({ ...turn, failed }, now + delay);
}

/* Invariant: The job of the item sleeps until its turn says something or ends. Both take the same locks, so what came
 * while the job was still at work is seen here.
 */
export function* parkTurnSteps(
  q: Q,
  job: Job,
  { turn, lookAt }: { turn: FollowedTurn; lookAt: number },
  now: number,
): Steps<boolean> {
  const { runnerEvent: e, runnerWork: w } = q.t;
  const payload = job.payload as Record<string, unknown>;
  yield* getWorkItemSteps(q, String(payload["itemId"]), true);
  const row = yield* lockExecutionSteps(q, turn.execution);
  const work = yield* q.one(
    q.orm.select().from(w).where(eq(w.executionId, turn.execution)).for("update"),
  );
  const unread = work
    ? yield* q.all(
        q.orm
          .selectDistinct({ type: e.type })
          .from(e)
          .where(
            and(
              eq(e.runId, work.runId),
              eq(e.generation, work.generation),
              gt(e.sequence, work.consumedSequence),
            ),
          ),
      )
    : [];
  const at = Math.max(now, lookAt);
  /* Why: What the last look could not handle is still unread, and the call that failed needs a moment. */
  const runAt = turn.failed
    ? at
    : !row || !isOpenExecution(row.state) || unread.some(({ type }) => !STEPS.includes(type ?? ""))
      ? now
      : unread.length > 0
        ? Math.min(at, now + STEPS_TOGETHER_MS)
        : at;
  return yield* parkLeasedJobSteps(q, job, {
    ...{ runAt, now, attempts: 0, renew: true },
    payload: { ...payload, follows: turn, waitsFor: [turn.execution] },
  });
}

/* Invariant: Called in the transaction that saves what the turn said. */
export function* wakeTurnJobSteps(q: Q, runId: string, type: string, now: number): Steps<boolean> {
  const { job: j, runnerWork: w } = q.t;
  const work = yield* q.one(q.orm.select({ id: w.executionId }).from(w).where(eq(w.runId, runId)));
  const itemId = work?.id ? (yield* workExecutionSteps(q, work.id))?.itemId : null;
  if (!itemId) return false;
  const at = STEPS.includes(type) ? now + STEPS_TOGETHER_MS : now;
  const woken = yield* q.all(
    q.orm
      .update(j)
      .set({ runAt: at })
      .where(and(followers(q, itemId, ["pending"]), gt(j.runAt, at)))
      .returning({ id: j.id }),
  );
  return woken.length > 0 && at === now;
}

/* Invariant: The job of the item sleeps until its next turn may start. A pause that somebody ended meanwhile is over. */
export function* parkPausedTurnSteps(
  q: Q,
  job: Job,
  { turn, lookAt }: { turn: PausedTurn; lookAt: number },
  now: number,
): Steps<boolean> {
  const payload = job.payload as Record<string, unknown>;
  yield* getWorkItemSteps(q, String(payload["itemId"]), true);
  const pause = yield* usagePauseSteps(q, turn.run);
  return yield* parkLeasedJobSteps(q, job, {
    ...{ runAt: Math.max(now, Math.min(lookAt, pause?.resumeAt ?? lookAt)) },
    ...{ attempts: 0, renew: true },
    payload: { ...payload, follows: turn, waitsFor: [] },
  });
}

/* Invariant: Another job of the item already follows its turn, and this one comes after it. That one can still read as
 * running when its control plane died.
 */
export function* turnFollowedElsewhereSteps(q: Q, itemId: string, jobId: number): Steps<boolean> {
  const row = yield* q.one(
    q.orm
      .select({ id: q.t.job.id })
      .from(q.t.job)
      .where(and(followers(q, itemId, ["pending", "running"]), ne(q.t.job.id, jobId)))
      .limit(1),
  );
  return row !== undefined;
}

/* Invariant: What followed this turn is done with it, so whatever the job does next is a new start. */
export function* leaveTurnSteps(q: Q, job: Job): Steps<unknown> {
  const { follows: _turn, waitsFor: _wait, ...payload } = job.payload as Record<string, unknown>;
  yield* saveLeasedPayloadSteps(q, job, payload);
  return payload;
}

/* Invariant: Called in the transaction that notes how this turn failed, so a job never reads its end twice. */
export function* leaveFailedTurnSteps(q: Q, itemId: string, execution: string): Steps<void> {
  const { job: j } = q.t;
  yield* q.exec(
    q.orm
      .update(j)
      .set({ payload: sql`${j.payload} - 'follows' - 'waitsFor'` })
      .where(
        and(
          inArray(j.queue, TURN_JOBS),
          eq(jsonField(j.payload, "itemId"), itemId),
          sql`${j.payload}->'follows'->>'execution' = ${execution}`,
        ),
      ),
  );
}

/* Invariant: An answer that was taken but not used yet, because whoever took it is gone, can be taken again. */
function* takeAgainSteps(q: Q, turn: Execution): Steps<void> {
  const { runnerWork: w } = q.t;
  if (turn.state !== "done") return;
  yield* q.exec(
    q.orm
      .update(w)
      .set({ endedAt: null, teardownConfirmedAt: null })
      .where(
        and(eq(w.executionId, turn.id), isNull(w.lostAt), eq(w.endedAt, w.teardownConfirmedAt)),
      ),
  );
}

/* Invariant: The item as long as its next turn still belongs to this run. */
export function* pausedItemSteps(
  q: Q,
  itemId: string,
  runId: string,
  now: number,
): Steps<WorkItemRecord | null> {
  const item = yield* getWorkItemSteps(q, itemId, true);
  if (item?.currentRunId === runId && !item.cancelRequested) {
    if (item.state === "recovering") return yield* applyWorkItemEventSteps(q, itemId, "recovered");
    if (item.state === "running") return item;
  }
  const run = yield* getRunSteps(q, runId);
  if (run?.status === "active") yield* markRunSteps(q, runId, "ended", now);
  yield* dropUsagePauseSteps(q, runId, now);
  return null;
}

/* Invariant: The item as long as this turn is still its newest one. An item that stopped meanwhile lets go of its run. */
export function* followedItemSteps(
  q: Q,
  itemId: string,
  execution: string,
  now: number,
): Steps<WorkItemRecord | null> {
  const item = yield* getWorkItemSteps(q, itemId, true);
  const turn = yield* itemTurnSteps(q, itemId);
  if (!item || turn?.id !== execution || turnRunId(turn) !== item.currentRunId) return null;
  if (item.state === "recovering" && !item.cancelRequested)
    return yield* applyWorkItemEventSteps(q, itemId, "recovered");
  if (!item.cancelRequested && (item.state === "running" || item.state === "awaiting_input")) {
    yield* takeAgainSteps(q, turn);
    return item;
  }
  const run = yield* getRunSteps(q, turnRunId(turn));
  if (run?.status === "active") yield* markRunSteps(q, run.id, "ended", now);
  return null;
}

/* Invariant: Nobody takes up a turn that Paws stopped, since its answer belongs to what came before. The next turn waits
 * until that one is over, and lets go of its machine.
 */
export function* behindStoppedTurnSteps(q: Q, job: Job, now: number): Steps<boolean> {
  const payload = job.payload as { itemId: string };
  const newest = yield* itemTurnSteps(q, payload.itemId);
  if (newest?.state !== "stopping" && newest?.state !== "cancelled") return false;
  const turn = (yield* lockExecutionSteps(q, newest.id))!;
  if (turn.state === "stopping")
    return yield* parkLeasedJobSteps(q, job, {
      ...{ runAt: now + STOPPING_LOOK_MS, now, attempts: job.attempts - 1 },
      payload: { ...payload, waitsFor: [turn.id] },
    });
  if (turn.reason === TURN_TIME_LIMIT) return false;
  const { runnerWork: w } = q.t;
  const held = yield* q.one(
    q.orm
      .select({ runId: w.runId })
      .from(w)
      .where(and(eq(w.executionId, turn.id), isNull(w.endedAt))),
  );
  if (held) yield* releaseRunCapacitySteps(q, held.runId, now);
  return false;
}
