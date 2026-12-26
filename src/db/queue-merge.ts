import { eq } from "drizzle-orm";
import { JOB_KIND } from "../core";
import type { Q, Steps } from "./db";
import { enqueueJobOnceSteps, reenqueueJobSteps } from "./jobs";

type QueuedMerge = {
  itemId: string;
  jobKey: string;
  payload: object;
  now: number;
  /* Why: Closeout can accept the same head again after its merge job finished, so that job is armed once more. */
  rearm?: true;
};

/* Invariant: The only place that queues a merge. Null means that the item's code leaves Paws as a
 * branch in a local folder, so nothing was queued.
 */
export function* queueMergeSteps(
  q: Q,
  { rearm, ...input }: QueuedMerge,
): Steps<{ id: number; armed: boolean } | null> {
  const { workItem } = q.t;
  const item = yield* q.one(
    q.orm
      .select({ delivery: workItem.delivery })
      .from(workItem)
      .where(eq(workItem.id, input.itemId)),
  );
  if (item?.delivery === "local_branch") return null;
  const { jobKey, now, payload } = input;
  const job = { queue: JOB_KIND.merge, jobKey, now, payload: { itemId: input.itemId, ...payload } };
  if (rearm) return yield* reenqueueJobSteps(q, job);
  const { id, inserted } = yield* enqueueJobOnceSteps(q, job);
  return { id, armed: inserted };
}
