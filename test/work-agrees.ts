import {
  blockOf,
  isWorkPlace,
  namesOf,
  stepOf,
  stepsAt,
  WORK_STEPS,
  type WorkflowStepState,
  type WorkStep,
} from "../src/core";
import { listWorkItems, newestFlowSteps, type Db } from "../src/db";
import type { Definition } from "../src/workflows/definition";

/* Invariant: What an item and the four steps of its newest run say differently. Read at any moment, also before a job ran. */
export async function disagreements(db: Db): Promise<string[]> {
  const found: string[] = [];
  for (const { id, state } of await listWorkItems(db)) {
    if (state === "proposed" || state === "planning") continue;
    const run = await db.run((q) => newestFlowSteps<Definition>(q, id));
    const block = run && blockOf(run.definition);
    const say = (words: string) => found.push(`${id} (${state}): ${words}`);
    if (!run) say("started and has no run");
    if (!run || !block) continue;
    if (state === "cancelled" && !run.closed) say("its run goes on");
    if (run.closed) {
      if (state !== "cancelled" && state !== "merged" && state !== "completed")
        say("its run ended");
      continue;
    }
    const names = namesOf(block);
    const steps = Object.fromEntries(
      WORK_STEPS.map((step) => [step, run.steps[names[step]]!.state]),
    ) as Record<WorkStep, WorkflowStepState>;
    const at = stepOf(steps);
    const shown = WORK_STEPS.map((step) => steps[step]).join(" ");
    if (state === "completed" || state === "merged") {
      if (steps.implement !== "done" || steps.closeout !== "done") say(shown);
      continue;
    }
    if (!isWorkPlace({ state, step: at })) say(shown);
    // Why: The pull request and the merge go on by themselves after the event opened them.
    const wanted = state === "merge_queue" ? null : stepsAt({ state, step: at }, false);
    if (wanted && WORK_STEPS.some((step) => steps[step] !== wanted[step])) say(shown);
  }
  return found;
}
