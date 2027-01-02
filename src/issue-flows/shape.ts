import { list } from "../core";

/* Invariant: What the choice and the start need to know of a flow. The whole form of a file is `Definition` in workflows. */
export type FlowShape = Readonly<{
  title: string;
  trigger: readonly Readonly<{ use: string; with: Readonly<Record<string, unknown>> }>[];
  steps: Readonly<
    Record<
      string,
      Readonly<{
        use: string;
        with: Readonly<Record<string, unknown>>;
        takes: Readonly<Record<string, string | readonly string[]>>;
        when?: string | readonly string[] | undefined;
        optional: boolean;
      }>
    >
  >;
  repositories: readonly string[];
}>;

/* Invariant: The trigger of Paws for an issue from any tracker. Only this one picks one flow for each issue. */
export const ISSUE = "paws/issue";

export type FlowStep = Pick<FlowShape["steps"][string], "takes" | "when">;

/* Invariant: The way of an optional step that failed. Every other way is a choice of the step. */
export const FAILED = "failed";
export const ways = (when: string | readonly string[] = []) =>
  list(when).map((one) => {
    const [name = "", choice = ""] = one.split(".");
    return { step: name, choice };
  });
/* Invariant: The steps that have to end before this one can start. */
export const before = (step: FlowStep) => [
  ...new Set([
    ...Object.values(step.takes).flatMap(list),
    ...ways(step.when).map((way) => way.step),
  ]),
];
/* Invariant: Every step that rests on this one, directly or through others. */
export function after({ steps }: Pick<FlowShape, "steps">, id: string): string[] {
  const found = new Set([id]);
  for (let moved = true; moved;) {
    moved = false;
    for (const [one, step] of Object.entries(steps))
      if (!found.has(one) && before(step).some((need) => found.has(need))) moved = !!found.add(one);
  }
  found.delete(id);
  return [...found];
}

/* Why: The database sorts the steps by name, so what each one waits for says their order. */
export function inOrder({ steps }: Pick<FlowShape, "steps">): string[] {
  const known = new Map<string, number>();
  const depth = (id: string): number => {
    const at =
      known.get(id) ??
      Math.max(0, ...before(steps[id]!).map((one) => (one === "trigger" ? 1 : depth(one) + 1)));
    known.set(id, at);
    return at;
  };
  return Object.keys(steps)
    .map((id) => ({ id, at: depth(id) }))
    .toSorted((a, b) => a.at - b.at)
    .map(({ id }) => id);
}

const step = (use: string, takes: Readonly<Record<string, string>>) => ({
  use,
  with: {},
  takes,
  optional: false,
});
/* Why: Part of Paws and not a file, so an issue always has a way. */
export const SHIPPED = "paws/issue-to-merge";
export const SHIPPED_FLOW: FlowShape = {
  title: "Normal issue",
  trigger: [{ use: ISSUE, with: {} }],
  steps: {
    implement: step("paws/implement", { plan: "trigger" }),
    closeout: step("paws/closeout", { change: "implement" }),
    pr: step("paws/pull-request", { passed: "closeout" }),
    merge: step("paws/merge", { pull: "pr" }),
  },
  repositories: [],
};
