import { blockOf } from "../core";
import { newestFlowSteps, type Q, type Steps } from "../db";
import { waitsForFlow, type Chosen, type IssueRun } from "./flows";
import { heldNow } from "./gate";
import { SHIPPED, type FlowShape } from "./shape";

export type ItemFlow = Readonly<{
  run: string;
  title: string;
  /* Invariant: The file below .paws/workflows. Null for the flow that is part of Paws. */
  file: string | null;
  why: Chosen["why"];
  /* Invariant: The steps that hold the work up now, before the agent or after Closeout. Null when nothing does. */
  waits: readonly Readonly<{ step: string; reason: string | null }>[] | null;
}>;

function waitsOf(run: IssueRun): string[] | null {
  if (waitsForFlow(run))
    return Object.keys(run.steps).filter(
      (id) => !["open", "done", "skipped"].includes(run.steps[id]!.state),
    );
  const held = heldNow(run, blockOf(run.definition)!);
  return held.length ? held : null;
}

/* Why: For a list that only says that work waits, with the link to its run. */
export function* waitingFlowSteps(q: Q, itemId: string) {
  const flow = yield* itemFlowSteps(q, itemId);
  /* Security: The steps of a run are only for who may see the run. Its page checks that. */
  return flow?.waits ? { flow: { ...flow, waits: [] } } : {};
}

/* Security: For somebody who may see the item already. It says what the run waits for, and nothing of what it holds. */
export function* itemFlowSteps(q: Q, itemId: string): Steps<ItemFlow | null> {
  const run = yield* newestFlowSteps<FlowShape>(q, itemId);
  if (!run) return null;
  const waits = run.endedAt === null ? waitsOf(run) : null;
  return {
    run: run.id,
    title: run.definition.title,
    file: run.workflow === SHIPPED ? null : `${run.workflow}.yaml`,
    why: run.why as Chosen["why"],
    waits: waits && waits.map((step) => ({ step, reason: run.steps[step]!.reason ?? null })),
  };
}
