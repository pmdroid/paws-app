import type { Delivery } from "./delivery";

// Invariant: Work-item states. The `work_item.state` CHECK list must match this union.
export const WORK_ITEM_STATES = [
  "planning",
  "proposed",
  "queued",
  "running",
  "paused",
  "awaiting_input",
  "recovering",
  "verifying",
  "failed",
  "merge_queue",
  "manual",
  "completed",
  "merged",
  "cancelled",
] as const;

export type WorkItemState = (typeof WORK_ITEM_STATES)[number];

export const TERMINAL_WORK_ITEM_STATES = ["completed", "merged", "cancelled"] as const;

export type TerminalWorkItemState = (typeof TERMINAL_WORK_ITEM_STATES)[number];

export const IN_FLIGHT_ITEM_STATES = [
  "running",
  "verifying",
  "recovering",
  "awaiting_input",
  "paused",
  "merge_queue",
] as const satisfies readonly WorkItemState[];

export const BLOCKING_QUESTION_EVENT = "blocking_question";

export const WORK_ITEM_EVENTS = [
  "dispatched",
  BLOCKING_QUESTION_EVENT,
  "answer_received",
  "pause",
  "resume",
  "restart",
  "lease_expired",
  "deferred",
  "recovered",
  "crash_budget_used",
  "turn_ended",
  "run_failed",
  "closeout_infra_failed",
  "closeout_accepted",
  "reverify_requested",
  "merge_accepted",
  "take_over",
  "answer_completed",
  "answer_stopped",
  "work_failed",
  "cancel",
  "start_timed_out",
  "work_started",
] as const;

export type WorkItemEvent = (typeof WORK_ITEM_EVENTS)[number];

export const DELEGATION_STATES = ["planning", "running", "stalled", "done", "cancelled"] as const;

export function isTerminalWorkItemState(state: WorkItemState): state is TerminalWorkItemState {
  return state === "completed" || state === "merged" || state === "cancelled";
}

export type Blocker = Readonly<{
  state: WorkItemState;
  /* Why: A question, a plan or a file finished before Paws made only code changes. */
  withoutCode?: boolean;
  mergeSha: string | null;
  delivery: Delivery;
  deliveredHead: string | null;
  completedWithoutChange?: boolean;
}>;

// Invariant: Local code work satisfies others only after the owner accepted it.
export function isBlockerSatisfied(blocker: Blocker): boolean {
  return (
    (blocker.state === "merged" && !!blocker.mergeSha) ||
    (blocker.state === "completed" && blocker.withoutCode === true) ||
    (blocker.state === "completed" &&
      blocker.delivery === "local_branch" &&
      (!!blocker.deliveredHead || blocker.completedWithoutChange === true))
  );
}

export function holdsExecution(row: {
  state: WorkItemState;
  liveRun: boolean | number;
  liveJob: boolean | number;
}): boolean {
  return (
    !!row.liveRun ||
    !!row.liveJob ||
    row.state === "running" ||
    row.state === "verifying" ||
    row.state === "recovering"
  );
}
