import { and, eq, isNull } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import {
  isTerminalWorkItemState,
  isWorkPlace,
  stepsAt,
  WORK_ITEM_STATES,
  WORK_STEPS,
  workAtPlace,
  type WorkItemState,
  type WorkStep,
} from "../src/core";
import { holdTurnSteps, insertStartedRunSteps, type pgSchema, type Db, type Q } from "../src/db";

const AT: Partial<Record<WorkItemState, WorkStep>> = {
  queued: "implement",
  running: "implement",
  verifying: "closeout",
  merge_queue: "pull_request",
  completed: "closeout",
  merged: "merge",
  failed: "implement",
};
type Changes = PgUpdateSetSource<typeof pgSchema.workItem>;

/* Why: Puts started work where a test wants it: the item and the steps of its run say the same. Without `at` a state that
 * fits every step leaves the steps as they are.
 */
export function* placeWorkSteps(
  q: Q,
  itemId: string,
  state: WorkItemState,
  set: Changes = {},
  at: WorkStep | undefined = AT[state],
) {
  const { workItem, workflowRun: run, workflowStep: step } = q.t;
  // Why: Waiting work has a turn that waits, and everybody else has none.
  if (state !== "queued")
    yield* holdTurnSteps(q, itemId, workAtPlace({ state, step: at ?? null }), 0);
  yield* q.exec(
    q.orm
      .update(workItem)
      .set({ ...set, state })
      .where(eq(workItem.id, itemId)),
  );
  const ofItem = eq(run.itemId, itemId);
  // Why: The flow of work that nobody started holds nothing yet, and most tests have none.
  if (state === "proposed" || state === "planning")
    return yield* q.exec(q.orm.delete(run).where(ofItem));
  const over = isTerminalWorkItemState(state);
  const open = q.orm
    .select({ id: run.id })
    .from(run)
    .where(and(ofItem, isNull(run.endedAt)));
  if (!(yield* q.one(open)) && !over) yield* insertStartedRunSteps(q, itemId, 0);
  const found = yield* q.one(open);
  if (!found) return;
  const closed = state === "cancelled" ? "stopped" : null;
  if (over)
    yield* q.exec(
      q.orm
        .update(run)
        .set({ closed, state: closed ?? "done", endedAt: 0 })
        .where(eq(run.id, found.id)),
    );
  // Why: Only the step where the work is can lose its turn.
  const interrupted = state === "recovering";
  yield* q.exec(
    q.orm
      .update(step)
      .set({ interrupted })
      .where(
        and(
          eq(step.runId, found.id),
          interrupted ? (at ? eq(step.workStep, at) : eq(step.state, "running")) : undefined,
        ),
      ),
  );
  const steps = stepsAt({ state, step: at ?? null }, false);
  if (!steps) return;
  // Why: The flow lets the pull request and the merge begin a moment after the event.
  const rows = state === "merge_queue" && at ? { ...steps, [at]: "running" as const } : steps;
  for (const [name, to] of Object.entries({
    implement: rows.implement,
    closeout: rows.closeout,
    pr: rows.pull_request,
    merge: rows.merge,
  }))
    yield* q.exec(
      q.orm
        .update(step)
        .set({ state: to })
        .where(and(eq(step.runId, found.id), eq(step.name, name))),
    );
  if (state === "queued")
    yield* holdTurnSteps(q, itemId, workAtPlace({ state, step: at ?? null }), 0);
}

export const placeWork = (
  db: Db,
  itemId: string,
  state: WorkItemState,
  set?: Changes,
  at?: WorkStep,
): Promise<void> => db.transaction((q) => placeWorkSteps(q, itemId, state, set, at));

export function* placeAllWorkSteps(q: Q, state: WorkItemState, set?: Changes) {
  const all = yield* q.all(q.orm.select({ id: q.t.workItem.id }).from(q.t.workItem));
  for (const { id } of all) yield* placeWorkSteps(q, id, state, set);
}
export const placeAllWork = (db: Db, state: WorkItemState, set?: Changes): Promise<void> =>
  db.transaction((q) => placeAllWorkSteps(q, state, set));

/* Why: A new state moves the steps of its run too. */
export function* setWorkSteps(q: Q, itemId: string, { state, ...set }: Changes) {
  if (state) yield* placeWorkSteps(q, itemId, state as WorkItemState, set);
  else yield* q.exec(q.orm.update(q.t.workItem).set(set).where(eq(q.t.workItem.id, itemId)));
}
export const setWork = (db: Db, itemId: string, set: Changes): Promise<void> =>
  db.transaction((q) => setWorkSteps(q, itemId, set));

/* Why: Every old word with every step it can be at. */
export const WORK_PLACES = WORK_ITEM_STATES.flatMap((state) =>
  [null, ...WORK_STEPS]
    .filter((step) => isWorkPlace({ state, step }))
    .map((step) => ({ state, step })),
);

/* Why: The steps of waiting work stay where they were, so the work has to get there first. */
export async function walkTo(db: Db, itemId: string, state: WorkItemState, step: WorkStep | null) {
  if (step === "closeout") await placeWork(db, itemId, "verifying");
  else if (step === "pull_request" || step === "merge")
    await placeWork(db, itemId, "merge_queue", {}, step);
  else if (step) await placeWork(db, itemId, "running");
  await placeWork(db, itemId, state, {}, step ?? undefined);
}
