import { getWorkItemSteps, type Db, type Job, type JobContext, type LeaveQueue } from "../db";
import type { ChangeRef, QueueEntry } from "../plugins";
import type { HostOf } from "./call";

/* Invariant: Asking twice changes nothing. Throws while the code host doesn't say that the pull request is out. */
export async function leaveHostQueue(
  hostOf: HostOf,
  { repository, number }: ChangeRef,
  signal: AbortSignal,
): Promise<QueueEntry["state"]> {
  const left = await hostOf(repository)?.mergeQueue?.leave({ repository, number }, { signal });
  if (left?.known === false) throw new Error(left.reason);
  return left?.value.state ?? "not_queued";
}

export function leaveQueueHandler(store: Db, hostOf: HostOf) {
  return async (job: Job, { signal }: Pick<JobContext, "signal">): Promise<void> => {
    const { work, ...change } = job.payload as LeaveQueue;
    const item = await store.run((q) => getWorkItemSteps(q, work));
    // Why: Work that is back in the merge lane decides there whether its pull request stays.
    if (item?.state !== "merge_queue") await leaveHostQueue(hostOf, change, signal);
  };
}
