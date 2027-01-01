import type { WorkflowRunState, WorkflowStepState } from "../core";
import { before, FAILED, list, ways, type Definition } from "./definition";

export type StepState = WorkflowStepState;
export type StepNow = Readonly<{ state: StepState; choice?: string }>;
export type Now = Readonly<Record<string, StepNow>>;
export type RunState = WorkflowRunState;

const ended = new Set<StepState>(["done", "skipped"]);
/* Invariant: `optional` lets the run go on without the result. */
const over = (definition: Definition, now: Now, id: string) =>
  id === "trigger" ||
  ended.has(now[id]!.state) ||
  (now[id]!.state === "failed" && definition.steps[id]!.optional);
const gave = (now: Now, id: string) => id === "trigger" || now[id]!.state === "done";

/* Why: Which open steps can start, and which never will. No clock and no database, so every case can be tested. */
export function settle(definition: Definition, was: Now): Now {
  const now: Record<string, StepNow> = { ...was };
  for (let moved = true; moved;) {
    moved = false;
    for (const [id, step] of Object.entries(definition.steps)) {
      if (now[id]!.state !== "open") continue;
      if (!before(step).every((one) => over(definition, now, one))) continue;
      const went = (way: { step: string; choice: string }) =>
        way.choice === FAILED
          ? now[way.step]!.state === "failed"
          : now[way.step]!.choice === way.choice;
      const right = !step.when || ways(step.when).some(went);
      const ports = Object.values(step.takes);
      const single = ports.every((ref) => typeof ref !== "string" || gave(now, ref));
      const some = !ports.length || ports.flatMap(list).some((ref) => gave(now, ref));
      now[id] = { state: right && single && some ? "ready" : "skipped" };
      moved = true;
    }
  }
  return now;
}

export function stateOf(definition: Definition, now: Now): RunState {
  const all = Object.entries(now);
  if (all.some(([, { state }]) => state === "ready" || state === "running")) return "running";
  if (all.some(([, { state }]) => state === "asking")) return "waiting";
  return all.every(([id]) => over(definition, now, id)) ? "done" : "stopped";
}
