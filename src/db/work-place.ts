import { and, eq, inArray, isNotNull, isNull, notExists, notInArray } from "drizzle-orm";
import {
  isAt,
  assertStepMove,
  blockOf,
  namesOf,
  STEP_MOVES,
  stepOf,
  stepsAt,
  wantsMerge,
  workAtPlace,
  WORK_STEPS,
  type StepsOfWork,
  type WorkflowStepState,
  type WorkItemState,
  type WorkPlace,
  type WorkStep,
} from "../core";
import type { Q, Steps } from "./db";
import { lockOpenFlowSteps } from "./issue-flows";
import {
  endWorkflowRunSteps,
  saveWorkflowRunSteps,
  WORK_KINDS,
  type WorkflowRunRow,
} from "./workflows";

/* Invariant: The step that the work is at, and the newest execution that began there. */
export type StepPlace = Readonly<{
  step: WorkStep;
  state: WorkflowStepState;
  executionId: string | null;
}>;

/* Invariant: Only for work with an open run. Work that nobody started is at no step. */
export function* stepPlacesSteps(q: Q, itemIds: readonly string[]): Steps<Map<string, StepPlace>> {
  const places = new Map<string, StepPlace>();
  if (!itemIds.length) return places;
  const { workflowRun: r, workflowStep: s } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        ...{ itemId: r.itemId, step: s.workStep, state: s.state, executionId: s.executionId },
      })
      .from(r)
      .innerJoin(s, eq(s.runId, r.id))
      .where(and(inArray(r.itemId, [...itemIds]), isNull(r.endedAt), isNotNull(s.workStep))),
  );
  for (const [itemId, steps] of Map.groupBy(rows, (row) => row.itemId!)) {
    const found = WORK_STEPS.map((step) => steps.find((row) => row.step === step)).find(
      (row) => row && row.state !== "done" && row.state !== "skipped",
    );
    if (!found) continue;
    const { state, executionId } = found;
    const step = found.step!;
    if (step === "implement" && (state === "open" || state === "ready")) continue;
    places.set(itemId, { step, state, executionId });
  }
  return places;
}

type Flow = WorkflowRunRow<StepsOfWork>;
/* Invariant: The open run of started work, or null. Only its rows say at which step the work is. */
export type PlacedWork = Readonly<{ place: WorkPlace; run: Flow | null }>;

const CANCELLED = "The work was cancelled.";

/* Invariant: Called with the lock of the item, and takes the one of its run. The agent has not begun with proposed work, so
 * that is at no step.
 */
export function* lockPlaceSteps(
  q: Q,
  item: Readonly<{ id: string; state: WorkItemState }>,
): Steps<PlacedWork> {
  const run = yield* lockOpenFlowSteps<StepsOfWork>(q, item.id);
  const block = run && blockOf(run.definition);
  const { state } = item;
  if (!run || !block || isAt(item, "start")) return { place: { state, step: null }, run };
  const names = namesOf(block);
  const steps = Object.fromEntries(WORK_STEPS.map((one) => [one, run.steps[names[one]]!.state]));
  return { place: { state, step: stepOf(steps as Parameters<typeof stepOf>[0]) }, run };
}

/* Invariant: Saves what the event made of the four steps, in its transaction. The run takes in what rests on them a moment
 * later: the commits, the other steps of the flow and whether it is over.
 */
export function* savePlaceSteps(q: Q, run: Flow, to: WorkPlace, now: number): Steps<void> {
  const block = blockOf(run.definition);
  if (!block) return;
  const names = namesOf(block);
  const state = (step: WorkStep) => run.steps[names[step]]!.state;
  if (state("implement") === "skipped") return;
  if (isAt(to, "cancelled")) {
    // Why: The flow itself went a way without a merge, and its other steps go on.
    if (state("pull_request") === "skipped" || state("merge") === "skipped") return;
    yield* endWorkflowRunSteps(q, run, "stopped", CANCELLED, now);
    return;
  }
  let moved: Flow = run;
  for (const step of WORK_STEPS) {
    const { interrupted: _, ...row } = moved.steps[names[step]]!;
    const lost = isAt(workAtPlace(to), "interrupted") && step === to.step;
    const put = lost ? { ...row, interrupted: true as const } : row;
    moved = { ...moved, steps: { ...moved.steps, [names[step]]: put } };
  }
  const next =
    stepsAt(to, wantsMerge(run.definition, block)) ??
    ({} as Partial<Record<WorkStep, WorkflowStepState>>);
  const move = (name: string, into: WorkflowStepState) => {
    assertStepMove(moved, name, into);
    const { reason: _, ...row } = moved.steps[name]!;
    moved = { ...moved, steps: { ...moved.steps, [name]: { ...row, state: into } } };
  };
  for (const step of WORK_STEPS) {
    const name = names[step];
    const was = moved.steps[name]!.state;
    const into = next[step];
    if (into === undefined || was === into) continue;
    // Why: A step that the flow passed by, a pull request that is given up, or a merge that still has to learn its commit.
    if (was !== "unclear" && !STEP_MOVES[was].includes(into)) move(name, "open");
    move(name, into);
  }
  yield* saveWorkflowRunSteps(q, run, moved, now);
}

/* Invariant: Whoever starts the work at a step names it there, in the same transaction and with the lock of the item. A merge
 * step that already reads what was merged keeps that one.
 */
export function* linkStepSteps(
  q: Q,
  itemId: string,
  step: WorkStep,
  executionId: string,
): Steps<void> {
  const { workflowRun: r, workflowStep: s, execution: e } = q.t;
  const open = q.orm
    .select({ id: r.id })
    .from(r)
    .where(and(eq(r.itemId, itemId), isNull(r.endedAt)));
  const own = q.orm
    .select({ id: e.id })
    .from(e)
    .where(and(eq(e.id, s.executionId), notInArray(e.kind, WORK_KINDS)));
  yield* q.exec(
    q.orm
      .update(s)
      .set({ executionId })
      .where(and(inArray(s.runId, open), eq(s.workStep, step), notExists(own))),
  );
}
