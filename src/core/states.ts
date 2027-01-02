import type { Delivery } from "./delivery";
import { WAITS_FOR, type Said, type WorkLife, type WorkStep } from "./work-said";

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
    (isAt(blocker, "merged") && !!blocker.mergeSha) ||
    (isAt(blocker, "finished") &&
      blocker.delivery === "local_branch" &&
      (!!blocker.deliveredHead || blocker.completedWithoutChange === true))
  );
}

/* Invariant: Whether the work goes on, waits for a person or is over. Where it is, its steps say. */
export function lifeOf(state: WorkItemState): WorkLife {
  const why = LIFE[state];
  if (why === null || why === "cancelled") return why ?? "open";
  return why === "merged" || why === "finished" ? "done" : "waiting";
}

/* Invariant: The step that the work is at, and whether something works there. */
export type WorkAt = Readonly<{
  step: WorkStep;
  /* Invariant: The next turn of the agent has no slot yet. */
  turnWaits: boolean;
  /* Invariant: What ran there was lost, and Paws goes on with it soon. */
  interrupted: boolean;
}>;
/* Invariant: The life of the work, and its place. That is null for work that nobody started, or that is over. */
export type Work = Readonly<{ state: WorkItemState; at: WorkAt | null }>;

/* Invariant: Where open work is. Only work that an older Paws started can be `nowhere`: it has no open run, so nothing goes on
 * with it, and somebody can cancel it.
 */
export const OPEN_PLACES = [
  "slot",
  "agent",
  "interrupted",
  "closeout",
  "delivery",
  "nowhere",
] as const;
/* Invariant: Somebody began with it, and it isn't over. */
export const UNDER_WAY = [
  "agent",
  "interrupted",
  "closeout",
  "delivery",
  "answer",
  "resume",
] as const;
export const OVER = ["merged", "finished", "cancelled"] as const;
export type Where =
  | (typeof OPEN_PLACES)[number]
  | (typeof WAITS_FOR)[number]
  | (typeof OVER)[number];

export const PLACES: readonly Where[] = [...OPEN_PLACES, ...WAITS_FOR, ...OVER];

/* Invariant: The one place that reads the old words of `work_item.state`. Null for open work, whose step says the rest. */
const LIFE: Readonly<Record<WorkItemState, Life | null>> = {
  planning: "start",
  proposed: "start",
  queued: null,
  running: null,
  recovering: null,
  verifying: null,
  merge_queue: null,
  awaiting_input: "answer",
  paused: "resume",
  failed: "retry",
  manual: "retry",
  merged: "merged",
  completed: "finished",
  cancelled: "cancelled",
};
export const statesAt = (where: Where | null): WorkItemState[] =>
  WORK_ITEM_STATES.filter((state) => LIFE[state] === where);

/* Invariant: One word for the life of the work, its step and what goes on there. */
export function whereOf({ state, at }: Work): Where {
  return LIFE[state] ?? openPlace(at);
}
function openPlace(at: WorkAt | null): Where {
  if (at === null) return "nowhere";
  if (at.interrupted) return "interrupted";
  if (at.step === "implement") return at.turnWaits ? "slot" : "agent";
  return at.step === "closeout" ? "closeout" : "delivery";
}

type Life = Exclude<Where, (typeof OPEN_PLACES)[number]>;
type Item = Pick<Work, "state">;

/* Invariant: Whether the work is at one of these places. Never for work that isn't there. Only an open place needs the step. */
export function isAt(work: Item | null | undefined, ...places: readonly Life[]): boolean;
export function isAt(work: Work | null | undefined, ...places: readonly Where[]): boolean;
export function isAt(work: Item | null | undefined, ...places: readonly Where[]): boolean {
  return !!work && places.includes(whereOf({ at: null, ...work }));
}
/* Invariant: Work whose next turn waits has no slot. */
export const holdsSlot = (row: Work & Record<"liveRun" | "liveJob", boolean | number>): boolean =>
  !!row.liveRun || !!row.liveJob || isAt(row, "agent", "closeout", "interrupted");
export const isOverAt = (where: Where): boolean => OVER.some((over) => over === where);
export const isOver = (work: Item | null | undefined): boolean => isAt(work, ...OVER);
export function saidOf(work: Work): Said {
  const why = LIFE[work.state];
  return {
    state: lifeOf(work.state),
    reason: why === "cancelled" ? null : why,
    step: work.at?.step ?? null,
  };
}
/* Invariant: The same word as `whereOf`, read from what Paws said. */
export function placeOf({
  state,
  reason,
  step,
  turnWaits = false,
  interrupted = false,
}: Said & Partial<Omit<WorkAt, "step">>): Where {
  if (state === "cancelled") return "cancelled";
  return reason ?? openPlace(step && { step, turnWaits, interrupted });
}
/* Invariant: Nobody has to do anything for the work to go on. */
export const isOpen = (work: Item | null | undefined): boolean =>
  !!work && LIFE[work.state] === null;
