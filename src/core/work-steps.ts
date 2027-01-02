import { WORK_STEPS, type WorkStep } from "./work-said";
import type { WorkflowRunState, WorkflowStepState } from "./workflow-states";

/* Invariant: What a workflow file calls each of the four, in their order. */
export const BLOCK = [
  "paws/implement",
  "paws/closeout",
  "paws/pull-request",
  "paws/merge",
] as const;

/* Invariant: Null for a step of any other kind. */
export const workStepOf = (use: string | undefined): WorkStep | null =>
  WORK_STEPS[(BLOCK as readonly (string | undefined)[]).indexOf(use)] ?? null;

type Ref = string | readonly string[];
export const list = (ref: Ref) => (typeof ref === "string" ? [ref] : [...ref]);
export type StepsOfWork = Readonly<{
  steps: Readonly<Record<string, Readonly<{ use: string; takes: Readonly<Record<string, Ref>> }>>>;
}>;
export type Block = Readonly<Record<"implement" | "closeout" | "pull" | "merge", string>>;
/* Invariant: The name of each step in a flow file, in the order of the work. */
export const namesOf = ({ implement, closeout, pull, merge }: Block) =>
  ({ implement, closeout, pull_request: pull, merge }) as const;

/* Invariant: The names that the file gave the four steps. Null for a workflow without them. */
export function blockOf({ steps }: StepsOfWork): Block | null {
  const [implement, closeout, pull, merge] = BLOCK.map((use) =>
    Object.keys(steps).find((id) => steps[id]!.use === use),
  );
  return implement && closeout && pull && merge ? { implement, closeout, pull, merge } : null;
}

/* Invariant: A later step of the flow takes the merged commit. */
export const wantsMerge = ({ steps }: StepsOfWork, { merge }: Block) =>
  Object.values(steps).some(({ takes }) => Object.values(takes).flatMap(list).includes(merge));

type StepState = WorkflowStepState;
type RunState = WorkflowRunState;
type Run = Readonly<{
  id: string;
  closed: string | null;
  state: RunState;
  steps: Readonly<Record<string, Readonly<{ state: StepState }>>>;
}>;

/* Invariant: Every move of a step that Paws may make. One that is missing here is a mistake in the code, and throws before
 * anything is saved.
 */
export const STEP_MOVES: Readonly<Record<StepState, readonly StepState[]>> = {
  open: ["ready", "running", "done", "failed", "skipped"],
  ready: ["open", "running", "asking", "done", "failed", "skipped"],
  running: ["open", "asking", "done", "failed", "skipped", "unclear"],
  asking: ["open", "ready", "done", "skipped"],
  done: ["open", "running"],
  skipped: ["open"],
  failed: ["open", "ready", "running", "done", "skipped"],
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

const closedToo = ({ closed }: Pick<Run, "closed">) =>
  closed === null ? "." : `, because the run is ${closed}.`;

/* Invariant: Asked for each single move, since one save can hold several. Staying in a state is no move. */
export function assertStepMove(
  run: Pick<Run, "id" | "closed" | "steps">,
  step: string,
  to: StepState,
): void {
  const from = run.steps[step]!.state;
  if (from === to || (run.closed === null && STEP_MOVES[from].includes(to))) return;
  throw new Error(
    `Workflow run ${run.id}: the step ${step} can't go from ${from} to ${to}${closedToo(run)}`,
  );
}

export function assertRunMove(run: Pick<Run, "id" | "closed" | "state">, to: RunState): void {
  const { state: from } = run;
  if (from === to || (run.closed === null && RUN_MOVES[from].includes(to))) return;
  throw new Error(`Workflow run ${run.id} can't go from ${from} to ${to}${closedToo(run)}`);
}
