import { newestFlowSteps, type Q, type Steps } from "../db";
import { waitsForFlow, type Chosen } from "./flows";
import { SHIPPED, type FlowShape } from "./shape";

export type ItemFlow = Readonly<{
  run: string;
  title: string;
  /* Invariant: The file below .paws/workflows. Null for the flow that is part of Paws. */
  file: string | null;
  why: Chosen["why"];
  /* Invariant: The steps that come now, before the agent. Null once the agent began or the run ended. */
  waits: readonly Readonly<{ step: string; reason: string | null }>[] | null;
}>;

/* Security: For somebody who may see the item already. It says what the run waits for, and nothing of what it holds. */
export function* itemFlowSteps(q: Q, itemId: string): Steps<ItemFlow | null> {
  const run = yield* newestFlowSteps<FlowShape>(q, itemId);
  if (!run) return null;
  const waits = run.endedAt === null && waitsForFlow(run);
  return {
    run: run.id,
    title: run.definition.title,
    file: run.workflow === SHIPPED ? null : `${run.workflow}.yaml`,
    why: run.why as Chosen["why"],
    waits: waits
      ? Object.entries(run.steps)
          .filter(([, { state }]) => !["open", "done", "skipped"].includes(state))
          .map(([step, { reason }]) => ({ step, reason: reason ?? null }))
      : null,
  };
}
