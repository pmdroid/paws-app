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

/* Why: Until the refactor has moved the agent, the pull request and the merge, Paws runs these four as one block, the way it
 * does today. The file already names all four, so it stays the same when they stand alone. */
export const BLOCK = [
  "paws/implement",
  "paws/closeout",
  "paws/pull-request",
  "paws/merge",
] as const;

/* Invariant: The names that the file gave the four steps. Null for a workflow without them. */
export function blockOf({ steps }: Pick<FlowShape, "steps">) {
  const [implement, closeout, pull, merge] = BLOCK.map((use) =>
    Object.keys(steps).find((id) => steps[id]!.use === use),
  );
  return implement && closeout && pull && merge ? { implement, closeout, pull, merge } : null;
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
