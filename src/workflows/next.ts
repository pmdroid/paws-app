import { after, before, FAILED, list, ways, type Definition } from "./definition";

export type StepState =
  | "open" /* Invariant: waits for steps before it */
  | "ready"
  | "running" /* Invariant: its execution isn't over: it waits, works or is on a virtual machine */
  | "asking" /* Invariant: waits for a person: a decision, or a virtual machine that somebody has to start */
  | "done"
  | "skipped"
  | "failed"
  | "unclear"; /* Invariant: it may have changed something outside, and nobody knows */
export type StepNow = Readonly<{ state: StepState; choice?: string }>;
export type Now = Readonly<Record<string, StepNow>>;
export type RunState = "running" | "waiting" | "stopped" | "done" | "replaced";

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

/* Why: Closeout, the pull request or the merge sends the change back: the agent works again, and every step that rested on
 * the old commit starts over. Steps before the agent stay, and so does a person's yes to the plan. */
export function sendBack(definition: Definition, was: Now, maker: string): Now {
  const now: Record<string, StepNow> = { ...was, [maker]: { state: "ready" } };
  for (const id of after(definition, maker)) now[id] = { state: "open" };
  return now;
}
