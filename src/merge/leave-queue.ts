import {
  getWorkItemSteps,
  mergeExecutionSteps,
  type Db,
  type Job,
  type JobContext,
  type LeaveQueue,
} from "../db";
import type { ChangeRef, QueueEntry } from "../plugins";
import { acceptedCommitSteps } from "./accepted";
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
    /* Why: Work that is back in the merge lane with the commit that it handed over decides there whether its pull request stays.
     * With another commit it may wait for a person, while the code host merges the old one. */
    const stays = await store.run(function* (q) {
      if ((yield* getWorkItemSteps(q, work))?.state !== "merge_queue") return false;
      const head = (yield* mergeExecutionSteps(q, work))?.input.head;
      return head !== undefined && (yield* acceptedCommitSteps(q, work, head));
    });
    if (!stays) await leaveHostQueue(hostOf, change, signal);
  };
}
