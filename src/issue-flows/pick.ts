import { ISSUE, SHIPPED, type FlowShape } from "./shape";

/* Invariant: Which one flow an issue takes. It has no clock and no database. A support ticket is different: every workflow that fits starts. */
type Doors = Pick<FlowShape, "trigger">;
export type Issue = Readonly<{
  repository: string | null;
  team?: string | undefined;
  project?: string | undefined;
  labels: readonly string[];
}>;
export type Flow = Readonly<{
  id: string;
  /* Invariant: The folder below .paws/workflows. Null for a file that lies directly in it. */
  team: string | null;
  /* Invariant: The repositories of the team. Null means every repository of the workspace. */
  repositories: readonly string[] | null;
  definition: Doors;
}>;
export const FLOW_WHYS = ["label", "team default", "default", "shipped"] as const;
export type Picked =
  | { kind: "flow"; id: string; why: (typeof FLOW_WHYS)[number] }
  | { kind: "refused"; reason: string };
export const DEFAULT = "default";

const same = (a: unknown, b: unknown) =>
  String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
const doors = ({ trigger }: Doors) => trigger.filter(({ use }) => use === ISSUE);
const nameOf = (id: string) => id.slice(id.lastIndexOf("/") + 1);

/* Invariant: Run when a file is read, together with `problems`. */
export function issueProblems(id: string, definition: Doors): string[] {
  const open = doors(definition);
  if (nameOf(id) === DEFAULT && !open.length)
    return [`default.yaml is the flow for issues, so its trigger has to be ${ISSUE}.`];
  /* Invariant: Without a team there are no people who may see the run or press its buttons. An issue has its own. */
  if (!id.includes("/") && open.length < definition.trigger.length)
    return [
      "A file directly in .paws/workflows is for issues. Put this one into the folder of a team.",
    ];
  if (nameOf(id) !== DEFAULT)
    return open.some(({ with: { label } }) => label === undefined)
      ? ["A flow for issues needs a label. The one flow without a label is default.yaml."]
      : [];
  if (open.some(({ with: { label } }) => label !== undefined))
    return [
      "default.yaml takes every issue that no label sends elsewhere, so it can't name a label.",
    ];
  if (id === DEFAULT && open.some(({ with: { from } }) => from !== undefined))
    return [
      "This default.yaml is for every team, so it can't name one. A team's own default.yaml can.",
    ];
  return [];
}

/* Security: The repositories that a flow names bind the issue too, not only its steps. Null when the flow may work there. */
export function elsewhere(
  id: string,
  { repositories }: Pick<FlowShape, "repositories">,
  repository: string | null,
): string | null {
  if (!repositories.length || repositories.some((one) => same(one, repository))) return null;
  const where = repository ? `is in ${repository}` : "has no repository";
  return `The workflow ${id} is only for ${repositories.join(", ")}, and this issue ${where}. Change the issue or the workflow and hand it over again.`;
}

export function pickFlow(flows: readonly Flow[], issue: Issue): Picked {
  const fitting = flows.flatMap((flow) => {
    if (flow.repositories && !flow.repositories.some((one) => same(one, issue.repository)))
      return [];
    const open = doors(flow.definition).filter(
      ({ with: { label, from } }) =>
        (label === undefined || issue.labels.some((one) => same(one, label))) &&
        (from === undefined || same(from, issue.team ?? "") || same(from, issue.project ?? "")),
    );
    return open.length
      ? [{ ...flow, label: open.some(({ with: { label } }) => label !== undefined) }]
      : [];
  });
  /* Invariant: A label wins over a default, and a team's own file wins over the one for everybody. */
  for (const label of [true, false])
    for (const own of [true, false]) {
      const here = fitting.filter((one) => one.label === label && (one.team !== null) === own);
      const ids = here.map(({ id }) => id).sort();
      if (here.length > 1)
        return {
          kind: "refused",
          reason: label
            ? `Two flows fit the labels of this issue: ${ids.join(", ")}. Take one label off and hand it over again.`
            : `Two teams have a default.yaml for this issue: ${ids.join(", ")}. Each needs "from" with its team in the tracker.`,
        };
      if (ids[0])
        return {
          kind: "flow",
          id: ids[0],
          why: label ? "label" : own ? "team default" : "default",
        };
    }
  return { kind: "flow", id: SHIPPED, why: "shipped" };
}
