import {
  isTerminalWorkItemState,
  whereOf,
  type Where,
  type Work,
  type WorkItemEvent,
  type WorkItemState,
} from "./states";
import { WORK_STEPS, type WorkStep } from "./work-said";
import type { WorkflowStepState } from "./workflow-states";

/* Invariant: How the life of the work goes, and at which of its four steps it is. Null before the agent begins. */
export type WorkPlace = Readonly<{ state: WorkItemState; step: WorkStep | null }>;

/* Invariant: What `isAt` asks for. */
export const workAtPlace = ({ state, step }: WorkPlace): Work => ({
  state,
  at: step && { step, turnWaits: state === "queued", interrupted: state === "recovering" },
});

export type TransitionResult =
  | Readonly<{ ok: true; from: WorkPlace; to: WorkPlace; event: WorkItemEvent }>
  | Readonly<{
      ok: false;
      from: WorkPlace;
      event: WorkItemEvent;
      reason: "illegal_transition" | "terminal";
    }>;

/* Invariant: `step` is where the event brings the work. Without one the work stays at its step. */
type Edge = Readonly<{
  from: WorkItemState;
  event: WorkItemEvent;
  to: WorkItemState;
  step?: WorkStep;
}>;

export const WORK_ITEM_EDGES: readonly Edge[] = [
  { from: "proposed", event: "work_started", to: "queued", step: "implement" },
  { from: "queued", event: "dispatched", to: "running" },
  { from: "queued", event: "work_failed", to: "failed" },
  { from: "queued", event: "blocking_question", to: "awaiting_input" },
  { from: "awaiting_input", event: "blocking_question", to: "awaiting_input" },
  { from: "running", event: "blocking_question", to: "awaiting_input" },
  { from: "verifying", event: "blocking_question", to: "awaiting_input" },
  { from: "merge_queue", event: "blocking_question", to: "awaiting_input" },
  { from: "recovering", event: "blocking_question", to: "awaiting_input" },
  { from: "awaiting_input", event: "answer_received", to: "running", step: "implement" },
  { from: "awaiting_input", event: "answer_completed", to: "completed", step: "closeout" },
  { from: "awaiting_input", event: "answer_stopped", to: "failed" },
  { from: "awaiting_input", event: "reverify_requested", to: "verifying", step: "closeout" },
  { from: "running", event: "pause", to: "paused" },
  { from: "queued", event: "pause", to: "paused" },
  { from: "verifying", event: "pause", to: "paused" },
  { from: "awaiting_input", event: "pause", to: "paused" },
  { from: "merge_queue", event: "pause", to: "paused" },
  { from: "paused", event: "resume", to: "running", step: "implement" },
  { from: "running", event: "lease_expired", to: "recovering" },
  { from: "verifying", event: "lease_expired", to: "recovering" },
  { from: "running", event: "deferred", to: "recovering" },
  { from: "verifying", event: "deferred", to: "recovering" },
  { from: "merge_queue", event: "lease_expired", to: "verifying", step: "closeout" },
  { from: "queued", event: "restart", to: "queued", step: "implement" },
  { from: "failed", event: "restart", to: "queued", step: "implement" },
  { from: "running", event: "restart", to: "queued", step: "implement" },
  { from: "paused", event: "restart", to: "queued", step: "implement" },
  { from: "awaiting_input", event: "restart", to: "queued", step: "implement" },
  { from: "recovering", event: "restart", to: "queued", step: "implement" },
  { from: "verifying", event: "restart", to: "queued", step: "implement" },
  { from: "merge_queue", event: "restart", to: "queued", step: "implement" },
  { from: "recovering", event: "recovered", to: "running", step: "implement" },
  { from: "recovering", event: "crash_budget_used", to: "failed" },
  { from: "running", event: "turn_ended", to: "verifying", step: "closeout" },
  { from: "running", event: "answer_completed", to: "completed", step: "closeout" },
  { from: "verifying", event: "answer_completed", to: "completed", step: "closeout" },
  { from: "running", event: "run_failed", to: "failed" },
  { from: "verifying", event: "closeout_infra_failed", to: "failed" },
  { from: "verifying", event: "closeout_accepted", to: "merge_queue", step: "pull_request" },
  { from: "queued", event: "closeout_accepted", to: "merge_queue", step: "pull_request" },
  { from: "running", event: "closeout_accepted", to: "merge_queue", step: "pull_request" },
  { from: "paused", event: "closeout_accepted", to: "merge_queue", step: "pull_request" },
  { from: "recovering", event: "closeout_accepted", to: "merge_queue", step: "pull_request" },
  { from: "awaiting_input", event: "closeout_accepted", to: "merge_queue", step: "pull_request" },
  { from: "verifying", event: "reverify_requested", to: "verifying", step: "closeout" },
  { from: "merge_queue", event: "reverify_requested", to: "verifying", step: "closeout" },
  { from: "merge_queue", event: "merge_accepted", to: "merged", step: "merge" },
  { from: "merge_queue", event: "work_failed", to: "failed" },
  { from: "failed", event: "take_over", to: "manual" },
];

const workItemTable = new Map<string, Edge>();
for (const edge of WORK_ITEM_EDGES) {
  const key = edgeKey(edge.from, edge.event);
  if (workItemTable.has(key)) throw new Error(`duplicate transition ${key}`);
  workItemTable.set(key, edge);
}

/* Invariant: The steps that work in a state can be at. */
const STEPS_AT: Readonly<Record<WorkItemState, readonly (WorkStep | null)[]>> = {
  proposed: [null],
  planning: [null],
  queued: ["implement"],
  running: ["implement"],
  verifying: ["closeout"],
  merge_queue: ["pull_request", "merge"],
  recovering: ["implement", "closeout"],
  paused: WORK_STEPS,
  awaiting_input: WORK_STEPS,
  failed: WORK_STEPS,
  manual: WORK_STEPS,
  completed: ["closeout"],
  merged: ["merge"],
  cancelled: [null, ...WORK_STEPS],
};

export const isWorkPlace = ({ state, step }: WorkPlace) => STEPS_AT[state].includes(step);

/* Invariant: The one decision over the life of the work and its step. Work can be cancelled wherever it is. */
export function transition(from: WorkPlace, event: WorkItemEvent): TransitionResult {
  if (event === "cancel")
    return isTerminalWorkItemState(from.state)
      ? { ok: false, from, event, reason: "terminal" }
      : { ok: true, from, to: { state: "cancelled", step: from.step }, event };
  const edge = workItemTable.get(edgeKey(from.state, event));
  if (!edge || !isWorkPlace(from)) return { ok: false, from, event, reason: "illegal_transition" };
  return { ok: true, from, to: { state: edge.to, step: edge.step ?? from.step }, event };
}

/* Invariant: Whether work in this state takes the event, wherever its step is. */
export const takesEvent = (state: WorkItemState, event: WorkItemEvent) =>
  event === "cancel" ? !isTerminalWorkItemState(state) : workItemTable.has(edgeKey(state, event));

/* Invariant: What each of the four steps is once the work has come to this place. Null when they stay as they are. The pull
 * request and the merge only open here, because other steps of the flow can stand before them.
 */
export function stepsAt(
  { state, step }: WorkPlace,
  wantsMerged: boolean,
): Readonly<Record<WorkStep, WorkflowStepState>> | null {
  if (state === "completed")
    return { implement: "done", closeout: "done", pull_request: "skipped", merge: "skipped" };
  if (state === "merged")
    return {
      ...{ implement: "done", closeout: "done", pull_request: "done" },
      merge: wantsMerged ? "ready" : "done",
    };
  const at = step === null ? -1 : WORK_STEPS.indexOf(step);
  const here =
    state === "failed"
      ? "failed"
      : state === "merge_queue"
        ? "open"
        : ["queued", "running", "verifying"].includes(state)
          ? "running"
          : null;
  if (at < 0 || here === null) return null;
  const all = WORK_STEPS.map((one, index) => [
    one,
    index < at ? "done" : index === at ? here : "open",
  ]);
  return Object.fromEntries(all) as Record<WorkStep, WorkflowStepState>;
}

/* Invariant: The step that the work is at, from what its four steps are: the first that isn't done. */
export const stepOf = (steps: Readonly<Record<WorkStep, WorkflowStepState>>): WorkStep =>
  WORK_STEPS.find((one) => steps[one] !== "done") ?? "merge";

function edgeKey(state: string, event: string): string {
  return `${state}|${event}`;
}

export type Moved = Readonly<{
  event: string;
  fromState: WorkItemState;
  fromStep: WorkStep | null;
  toState: WorkItemState;
  toStep: WorkStep | null;
}>;
/* Invariant: After these events the work waits for its next turn. */
const ASKS_FOR_TURN = ["work_started", "restart"];
/* Invariant: With these events a turn of the agent begins. The work is somewhere else before each of them. */
export const TURN_BEGINS = ["dispatched", "answer_received", "resume", "recovered"] as const;
/* Invariant: These events say that a turn of the agent was under way. */
const TURN_ENDS = ["turn_ended", "run_failed", "deferred", "lease_expired"];

/* Invariant: Where one saved event brought the work. The saved step says which one it is, and the event what went on there. */
export const cameTo = ({ event, fromStep, toState, toStep }: Moved): Where =>
  whereOf({
    state: toState,
    at: toStep && {
      step: toStep,
      turnWaits: ASKS_FOR_TURN.includes(event),
      interrupted: event === "deferred" || (event === "lease_expired" && fromStep === toStep),
    },
  });

/* Why: Nothing was saved of the time before the first event. Work that Paws had then waited for its first turn. */
const cameFrom = ({ event, fromState, fromStep }: Moved): Where =>
  whereOf({
    state: fromState,
    at: {
      step: fromStep ?? "implement",
      turnWaits: !TURN_ENDS.includes(event),
      interrupted: event === "recovered",
    },
  });

/* Invariant: The saved events of one piece of work in their order, each with the place it left and the place it came to. */
export function movesOf<E extends Moved>(events: readonly E[]): (E & { from: Where; to: Where })[] {
  let from: Where | null = null;
  return events.map((event) => {
    const move = { ...event, from: from ?? cameFrom(event), to: cameTo(event) };
    from = move.to;
    return move;
  });
}
