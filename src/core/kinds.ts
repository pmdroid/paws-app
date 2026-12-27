export const JOB_KIND = {
  command: "core.command",
  resume: "run.resume",
  start: "item.start",
  reverify: "run.reverify",
  merge: "github.merge",
  queueConflicts: "github.queue_conflicts",
  closeStoppedPull: "github.close_stopped",
  /* Why: One per GitHub review id; the payload names the review, not the item, so a restart keeps
   * it.
   */
  pullReview: "github.pull_review",
  pullComments: "github.pull_comments",
  ciHistory: "github.ci_history",
  linearComments: "linear.comments",
  catchup: "linear.catchup",
  linkAskReminder: "linear.link_ask_reminder",
  reaskQuestion: "question.reask",
  itemLimitsSaved: "item.limits_saved",
  workSchedule: "work.schedule",
  runnerSetupCheck: "runner_setup.check",
  runnerRepositoryCheck: "runner_repository.check",
  schedulerTick: "scheduler.tick",
  runnerTurn: "runner.turn",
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
