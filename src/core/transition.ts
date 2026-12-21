import { isTerminalWorkItemState, type WorkItemEvent, type WorkItemState } from "./states";

export type TransitionOk<State extends string, Event extends string> = {
  ok: true;
  from: State;
  to: State;
  event: Event;
};

export type TransitionErr<State extends string, Event extends string> = {
  ok: false;
  from: State;
  event: Event;
  reason: "illegal_transition" | "terminal";
};

export type TransitionResult<State extends string, Event extends string> =
  | TransitionOk<State, Event>
  | TransitionErr<State, Event>;

type Edge<State extends string, Event extends string> = {
  from: State;
  event: Event;
  to: State;
};

/**
 * Legal work-item edges. `cancel` is not listed: it leaves every non-terminal state.
 */
export const WORK_ITEM_EDGES: readonly Edge<WorkItemState, WorkItemEvent>[] = [
  { from: "proposed", event: "work_started", to: "queued" },
  { from: "queued", event: "dispatched", to: "running" },
  { from: "queued", event: "start_timed_out", to: "failed" },
  { from: "queued", event: "blocking_question", to: "awaiting_input" },
  { from: "awaiting_input", event: "blocking_question", to: "awaiting_input" },
  { from: "running", event: "blocking_question", to: "awaiting_input" },
  { from: "verifying", event: "blocking_question", to: "awaiting_input" },
  { from: "merge_queue", event: "blocking_question", to: "awaiting_input" },
  { from: "recovering", event: "blocking_question", to: "awaiting_input" },
  { from: "awaiting_input", event: "answer_received", to: "running" },
  { from: "awaiting_input", event: "answer_completed", to: "completed" },
  { from: "awaiting_input", event: "answer_stopped", to: "failed" },
  { from: "awaiting_input", event: "reverify_requested", to: "verifying" },
  { from: "running", event: "pause", to: "paused" },
  { from: "queued", event: "pause", to: "paused" },
  { from: "verifying", event: "pause", to: "paused" },
  { from: "awaiting_input", event: "pause", to: "paused" },
  { from: "merge_queue", event: "pause", to: "paused" },
  { from: "paused", event: "resume", to: "running" },
  { from: "running", event: "lease_expired", to: "recovering" },
  { from: "verifying", event: "lease_expired", to: "recovering" },
  { from: "running", event: "deferred", to: "recovering" },
  { from: "verifying", event: "deferred", to: "recovering" },
  { from: "merge_queue", event: "lease_expired", to: "verifying" },
  { from: "queued", event: "restart", to: "queued" },
  { from: "failed", event: "restart", to: "queued" },
  { from: "running", event: "restart", to: "queued" },
  { from: "paused", event: "restart", to: "queued" },
  { from: "awaiting_input", event: "restart", to: "queued" },
  { from: "recovering", event: "restart", to: "queued" },
  { from: "verifying", event: "restart", to: "queued" },
  { from: "merge_queue", event: "restart", to: "queued" },
  { from: "recovering", event: "recovered", to: "running" },
  { from: "recovering", event: "crash_budget_used", to: "failed" },
  { from: "running", event: "turn_ended", to: "verifying" },
  { from: "running", event: "answer_completed", to: "completed" },
  { from: "verifying", event: "answer_completed", to: "completed" },
  { from: "running", event: "artifact_completed", to: "completed" },
  { from: "running", event: "run_failed", to: "failed" },
  { from: "verifying", event: "closeout_infra_failed", to: "failed" },
  { from: "verifying", event: "closeout_accepted", to: "merge_queue" },
  { from: "queued", event: "closeout_accepted", to: "merge_queue" },
  { from: "running", event: "closeout_accepted", to: "merge_queue" },
  { from: "paused", event: "closeout_accepted", to: "merge_queue" },
  { from: "recovering", event: "closeout_accepted", to: "merge_queue" },
  { from: "awaiting_input", event: "closeout_accepted", to: "merge_queue" },
  { from: "verifying", event: "reverify_requested", to: "verifying" },
  { from: "merge_queue", event: "reverify_requested", to: "verifying" },
  { from: "merge_queue", event: "merge_accepted", to: "merged" },
  { from: "merge_queue", event: "work_failed", to: "failed" },
  { from: "failed", event: "take_over", to: "manual" },
];

const workItemTable = edgeTable(WORK_ITEM_EDGES);

/**
 * The only way a work item changes state. Pure: no database and no side effects.
 * Persistence, outbox rows, and jobs belong in the same transaction as the caller.
 */
export function transition(
  state: WorkItemState,
  event: WorkItemEvent,
): TransitionResult<WorkItemState, WorkItemEvent> {
  if (event === "cancel") {
    if (isTerminalWorkItemState(state)) {
      return { ok: false, from: state, event, reason: "terminal" };
    }
    return { ok: true, from: state, to: "cancelled", event };
  }
  return lookup(workItemTable, state, event);
}

function edgeTable<State extends string, Event extends string>(
  edges: readonly Edge<State, Event>[],
): Map<string, State> {
  const table = new Map<string, State>();
  for (const edge of edges) {
    const key = edgeKey(edge.from, edge.event);
    if (table.has(key)) {
      throw new Error(`duplicate transition ${key}`);
    }
    table.set(key, edge.to);
  }
  return table;
}

function lookup<State extends string, Event extends string>(
  table: Map<string, State>,
  state: State,
  event: Event,
): TransitionResult<State, Event> {
  const to = table.get(edgeKey(state, event));
  if (to === undefined) {
    return { ok: false, from: state, event, reason: "illegal_transition" };
  }
  return { ok: true, from: state, to, event };
}

function edgeKey(state: string, event: string): string {
  return `${state}|${event}`;
}
