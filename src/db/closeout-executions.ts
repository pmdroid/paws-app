import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { JOB_KIND } from "../core";
import { parkVerificationSteps } from "./closeout-waits";
import type { Q, Steps } from "./db";
import { isOpenExecution, lockExecutionSteps } from "./executions";
import { getWorkItemSteps, type WorkItemRecord } from "./items";
import { enqueueJobSteps, hasOpenItemJobSteps, isJobCurrentSteps, type Job } from "./jobs";
import { jsonField } from "./json-text";
import { getRunSteps, markRunSteps } from "./runs";
import { workExecutionSteps } from "./work-executions";

/* Why: The end of an execution wakes Closeout. This is only for one that never gets a runner, so that Closeout looks at
 * the machine again.
 */
const LOOK_AGAIN_MS = 5 * 60_000;

type Waiting = { itemId: string; executions: readonly string[] };

/* Invariant: Locks what Closeout waits for until its job is saved. An end that came before is seen here, and one that
 * comes after finds the job.
 */
function* nextLookSteps(q: Q, { itemId, executions }: Waiting, now: number): Steps<number> {
  yield* getWorkItemSteps(q, itemId, true);
  for (const id of executions.toSorted()) {
    const row = yield* lockExecutionSteps(q, id);
    if (!row || !isOpenExecution(row.state)) return now;
  }
  return now + LOOK_AGAIN_MS;
}

/* Invariant: Ends the turn of Closeout's own job. The job says which executions wake it. */
export function* parkCloseoutSteps(
  q: Q,
  job: Job,
  waiting: Waiting & { runId: string | null },
  now: number,
): Steps<boolean> {
  const runAt = yield* nextLookSteps(q, waiting, now);
  return yield* parkVerificationSteps(q, job, now, runAt, null, {
    ...(job.payload as Record<string, unknown>),
    verificationWaitRunId: waiting.runId,
    waitsFor: waiting.executions,
  });
}

/* Invariant: A Closeout that began in the job of the agent's turn goes on in a job of its own. Only the holder of the
 * turn's job can make that, so there is one.
 */
export function* handOverCloseoutSteps(
  q: Q,
  job: Job,
  item: Pick<WorkItemRecord, "id">,
  waiting: { executions: readonly string[]; payload: Record<string, unknown> },
  now: number,
): Steps<boolean> {
  const runAt = yield* nextLookSteps(q, { itemId: item.id, ...waiting }, now);
  const current = yield* getWorkItemSteps(q, item.id);
  if (!current || current.cancelRequested || current.state !== "verifying") return false;
  if (!(yield* isJobCurrentSteps(q, job))) return false;
  yield* enqueueJobSteps(q, {
    queue: JOB_KIND.reverify,
    payload: {
      ...waiting.payload,
      itemId: item.id,
      verificationWaitRunId: current.currentRunId,
      waitsFor: waiting.executions,
    },
    runAt,
    now,
  });
  return true;
}

/* Why: A turn's job that starts on an item in Closeout comes from a control plane that died in there. */
export function* takeOverCloseoutSteps(
  q: Q,
  job: Job,
  itemId: string,
  now: number,
): Steps<boolean> {
  const item = yield* getWorkItemSteps(q, itemId, true);
  if (item?.state !== "verifying" || item.currentRunId === null) return false;
  if (yield* hasOpenItemJobSteps(q, JOB_KIND.reverify, item.id, job.id)) return false;
  const runId = item.currentRunId;
  if (!(yield* isJobCurrentSteps(q, job))) return false;
  const payload = { itemId, turn: { runId }, verificationWaitRunId: runId };
  yield* enqueueJobSteps(q, { queue: JOB_KIND.reverify, payload, now });
  if ((yield* getRunSteps(q, runId))?.status === "active")
    yield* markRunSteps(q, runId, "ended", now);
  return true;
}

/* Invariant: Wakes the job of the item that waits for this execution. Can come twice and changes nothing then. A job that
 * isn't parked looks by itself before it parks.
 */
export function* wakeWaitingJobSteps(q: Q, executionId: string, now: number): Steps<boolean> {
  const { job: j } = q.t;
  const itemId = (yield* workExecutionSteps(q, executionId))?.itemId;
  if (itemId === undefined) return false;
  const woken = yield* q.all(
    q.orm
      .update(j)
      .set({ runAt: now })
      .where(
        and(
          inArray(j.queue, [JOB_KIND.reverify, JOB_KIND.start, JOB_KIND.resume]),
          eq(j.status, "pending"),
          gt(j.runAt, now),
          eq(jsonField(j.payload, "itemId"), itemId),
          sql`${j.payload}->'waitsFor' @> ${JSON.stringify([executionId])}::text::jsonb`,
        ),
      )
      .returning({ id: j.id }),
  );
  return woken.length > 0;
}
