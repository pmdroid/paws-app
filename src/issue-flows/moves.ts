import type { WorkflowRunRow, WorkflowStepRow } from "../db";

type StepState = WorkflowStepRow["state"];
type RunState = WorkflowRunRow["state"];

/* Invariant: Every move of a step that Paws may make. One that is missing here is a mistake in the code, and throws before
 * anything is saved.
 */
export const STEP_MOVES: Readonly<Record<StepState, readonly StepState[]>> = {
  open: ["ready", "running", "done", "skipped"],
  ready: ["open", "running", "asking", "done", "failed", "skipped"],
  running: ["open", "asking", "done", "failed", "skipped", "unclear"],
  asking: ["open", "ready", "done", "skipped"],
  done: ["open", "running"],
  skipped: ["open"],
  failed: ["open", "ready", "done", "skipped"],
  unclear: ["open", "ready", "done"],
};

/* Invariant: `stopped` is also a run that is stuck at a failed step, and that one goes on after a retry. A run that somebody
 * stopped is closed, and then nothing moves.
 */
export const RUN_MOVES: Readonly<Record<RunState, readonly RunState[]>> = {
  running: ["waiting", "stopped", "done", "replaced"],
  waiting: ["running", "stopped", "done", "replaced"],
  stopped: ["running", "waiting", "done", "replaced"],
  done: [],
  replaced: [],
};

const closedToo = ({ closed }: Pick<WorkflowRunRow, "closed">) =>
  closed === null ? "." : `, because the run is ${closed}.`;

/* Invariant: Asked for each single move, since one save can hold several. Staying in a state is no move. */
export function assertStepMove(
  run: Pick<WorkflowRunRow, "id" | "closed" | "steps">,
  step: string,
  to: StepState,
): void {
  const from = run.steps[step]!.state;
  if (from === to || (run.closed === null && STEP_MOVES[from].includes(to))) return;
  throw new Error(
    `Workflow run ${run.id}: the step ${step} can't go from ${from} to ${to}${closedToo(run)}`,
  );
}

export function assertRunMove(
  run: Pick<WorkflowRunRow, "id" | "closed" | "state">,
  to: RunState,
): void {
  const { state: from } = run;
  if (from === to || (run.closed === null && RUN_MOVES[from].includes(to))) return;
  throw new Error(`Workflow run ${run.id} can't go from ${from} to ${to}${closedToo(run)}`);
}
