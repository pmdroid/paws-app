import type { Delivery } from "./delivery";
import type { WorkStep } from "./work-steps";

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
  "work_started",
] as const;

export type WorkItemEvent = (typeof WORK_ITEM_EVENTS)[number];

export function isTerminalWorkItemState(state: WorkItemState): state is TerminalWorkItemState {
  return state === "completed" || state === "merged" || state === "cancelled";
}

export type Blocker = Readonly<{
  state: WorkItemState;
  mergeSha: string | null;
  delivery: Delivery;
  deliveredHead: string | null;
  completedWithoutChange?: boolean;
}>;

// Invariant: Local code work satisfies others only after the owner accepted it.
export function isBlockerSatisfied(blocker: Blocker): boolean {
  return (
    (blocker.state === "merged" && !!blocker.mergeSha) ||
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

export type WorkLife = "open" | "waiting" | "done" | "cancelled";

/* Invariant: Whether the work goes on, waits for a person or is over. Where it is, its steps say. */
export function lifeOf(state: WorkItemState): WorkLife {
  if (state === "cancelled") return "cancelled";
  if (state === "merged" || state === "completed") return "done";
  return OPEN.has(state) ? "open" : "waiting";
}
const OPEN: ReadonlySet<WorkItemState> = new Set([
  "queued",
  "running",
  "recovering",
  "verifying",
  "merge_queue",
]);

/* Invariant: The same as `holdsExecution`, from the life of the work and its step. Work whose next turn waits has no slot. */
export function holdsSlot(row: {
  life: WorkLife;
  running: WorkStep | null;
  waitsForTurn: boolean;
  liveRun: boolean | number;
  liveJob: boolean | number;
}): boolean {
  if (row.liveRun || row.liveJob) return true;
  if (row.life !== "open") return false;
  return row.running === "closeout" || (row.running === "implement" && !row.waitsForTurn);
}
