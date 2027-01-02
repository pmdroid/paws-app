export const JOB_KIND = {
  command: "core.command",
  resume: "run.resume",
  start: "item.start",
  reverify: "run.reverify",
  merge: "github.merge",
  queueConflicts: "github.queue_conflicts",
  closeStoppedPull: "github.close_stopped",
  leaveMergeQueue: "github.leave_merge_queue",
  /* Why: One per GitHub review id; the payload names the review, not the item, so a restart keeps
   * it.
   */
  pullReview: "github.pull_review",
  pullComments: "github.pull_comments",
  ciHistory: "github.ci_history",
  evidenceUpload: "evidence.upload",
  itemLimitsSaved: "item.limits_saved",
  workSchedule: "work.schedule",
  /* Why: Makes the tracker issue of work that begins here, and then starts the work. */
  workIssue: "work.issue",
  workLiveness: "work.liveness",
  runnerSetupCheck: "runner_setup.check",
  schedulerTick: "scheduler.tick",
  /* Why: The trigger that raises the number of a piece of work lets the job with this name as its key come at once. */
  statusLook: "status.look",
  // Invariant: The job is stored under the name of the first provider that had snapshots.
  vmSnapshots: "issue-vm.boat-snapshot",
} as const;

export const OUTBOX_ACTIVITY = {
  target: "linear",
  op: "activity",
} as const;

export const MERGE_WORK = {
  queue: JOB_KIND.merge,
  queuePrefix: `${JOB_KIND.merge}.`,
} as const;

export function isMergeWork(queue: string): boolean {
  return queue === MERGE_WORK.queue || queue.startsWith(MERGE_WORK.queuePrefix);
}
