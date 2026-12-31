import { z } from "zod";
import type { PluginField, PluginWork, WorkflowForm, WorkflowShown } from "../dashboard";
import { fieldKind } from "../plugin-packages";
import { Message, Period, pluginAddress, Proposal, Thing, Work, type Contract } from "../plugins";

/* Security: Only what this person may see and open. Everything else that a plugin or a helper gave is plain text. */
export type Sight = Readonly<{
  work: ReadonlyMap<string, PluginWork>;
  hosts: readonly string[];
}>;

type Values = Readonly<Record<string, unknown>>;
const isObject = (value: unknown): value is Values =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const Things = Thing.array();

const LABELS: Readonly<Record<string, string>> = {
  accept: "Done when",
  base: "Based on",
  flag: "Feature flag",
  from: "From",
  merged: "Merged commit",
  missing: "Find out first",
  notes: "Notes for you",
  source: "Came from",
  to: "Until",
};
const label = (name: string) =>
  LABELS[name] ?? name.replace(/[-_]/g, " ").replace(/^./, (first) => first.toUpperCase());

type Json = Readonly<{ properties?: Record<string, Values>; required?: readonly string[] }>;
const jsonOf = (contract: Contract | undefined) =>
  (contract
    ? z.toJSONSchema(contract.schema, { io: "input", unrepresentable: "any" })
    : {}) as Json;

/* Invariant: The IDs of all work that these results name, so one query can say which of it this person may see. */
export function workIn(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(workIn);
  if (!isObject(value)) return [];
  return Object.entries(value).flatMap(([name, one]) =>
    name === "work" && typeof one === "string" ? [one] : workIn(one),
  );
}

/* Invariant: `place` names where these lines stand in the run. */
export const thingId = (place: string, index: number) => `${place}.${index}`;

function thingsOf(things: readonly Thing[], sight: Sight, place: string) {
  const seen = things.flatMap(({ title, link, work, group, count }, index) => {
    const known = work === undefined ? null : sight.work.get(work);
    if (known === undefined) return [];
    return [
      {
        ...{ id: thingId(place, index), title, work: known },
        link: pluginAddress(link, sight.hosts),
        ...{ group: group ?? null, count: count ?? null },
      },
    ];
  });
  return { things: seen, hidden: things.length - seen.length };
}

const textOf = (value: unknown): string =>
  typeof value === "string"
    ? value
    : typeof value === "boolean"
      ? value
        ? "Yes"
        : "No"
      : Array.isArray(value) && value.every((one) => typeof one !== "object")
        ? value.map(textOf).join("\n")
        : JSON.stringify(value, null, 2);

/* Invariant: A contract that Paws doesn't know is shown by its fields, so a new plugin needs no page. */
export function shownOf(
  contract: Contract | undefined,
  value: unknown,
  sight: Sight,
  place = "",
): WorkflowShown {
  const shown: WorkflowShown = { title: null, link: null, parts: [], things: [], hidden: 0 };
  if (value === undefined || value === null) return shown;
  if (!isObject(value)) {
    shown.parts.push({ label: "Result", text: textOf(value), at: null });
    return shown;
  }
  const { properties = {} } = jsonOf(contract);
  /* Why: The database sorts the names of the fields, so the contract says their order. */
  const names = [...new Set([...Object.keys(properties), ...Object.keys(value)])];
  for (const name of names) {
    const one = value[name];
    if (one === undefined || one === null || one === "") continue;
    const link = name === "link" ? pluginAddress(one, sight.hosts) : null;
    if (name === "title" && typeof one === "string") shown.title = one;
    else if (link) shown.link = link;
    else if (name === "work" && typeof one === "string") {
      const work = sight.work.get(one);
      if (work)
        shown.things.push({
          ...{ id: thingId(place, 0), title: work.title, link: null, work },
          ...{ group: null, count: null },
        });
      else shown.hidden += 1;
    } else if (Array.isArray(one) && one.length === 0) continue;
    else if (Array.isArray(one) && Things.safeParse(one).success) {
      const { things, hidden } = thingsOf(Things.parse(one), sight, place);
      shown.things.push(...things);
      shown.hidden += hidden;
    } else {
      const time =
        typeof one === "number" &&
        (contract?.name === Period.name || fieldKind(properties[name]) === "time");
      shown.parts.push({
        label: String(properties[name]?.title ?? label(name)),
        ...(time ? { text: null, at: one } : { text: textOf(one), at: null }),
      });
    }
  }
  return shown;
}

/* Security: The only results that a person changes before saying yes. Notes for people and links stay as they came. */
const CHANGED_BY_PEOPLE: ReadonlyMap<string, readonly string[]> = new Map([
  [Proposal.name, ["title", "problem", "evidence", "scope", "accept", "repository"]],
  [Work.name, ["title", "text", "repository"]],
  [Message.name, ["title", "text"]],
]);
export const changesOf = (contract: Contract | undefined) =>
  contract && CHANGED_BY_PEOPLE.get(contract.name);

const LONG = 500;
export function formOf(
  contract: Contract,
  value: unknown,
  repositories: readonly string[],
  only?: readonly string[],
): WorkflowForm {
  const { properties = {}, required = [] } = jsonOf(contract);
  const fields = (only ?? Object.keys(properties)).flatMap((name): PluginField[] => {
    const schema = properties[name];
    const kind = fieldKind(schema);
    if (!schema || !kind) return [];
    const about = { name, required: required.includes(name) };
    const named = { ...schema, title: schema.title ?? label(name) };
    if (name === "repository" && kind === "text") {
      const oneOf = repositories.map((one) => ({ const: one, title: one }));
      return [{ ...about, kind: "repository", schema: { ...named, shows: "repository", oneOf } }];
    }
    const lines = kind === "text" && Number(schema.maxLength ?? 0) > LONG && name !== "link";
    return [{ ...about, kind, schema: { ...named, ...(lines ? { lines } : {}) } }];
  });
  const given = isObject(value) ? value : {};
  return {
    fields,
    value: Object.fromEntries(
      fields.flatMap(({ name }) => (given[name] === undefined ? [] : [[name, given[name]]])),
    ),
  };
}

/* Security: Takes only the fields of the form, so a page can't slip in anything else. */
export function filledIn(
  { fields }: WorkflowForm,
  given: Values,
  from: Values = {},
): Record<string, unknown> {
  const taken = fields.flatMap(({ name, required }) => {
    if (!Object.hasOwn(given, name)) return [];
    const empty = given[name] === "" || given[name] === null;
    return [[name, empty && !required ? undefined : given[name]] as const];
  });
  return { ...from, ...Object.fromEntries(taken) };
}

/* Why: A person can't type a list here, such as the lines of evidence. An empty one is what they mean. */
export const emptyLists = (contract: Contract) =>
  Object.fromEntries(
    Object.entries(jsonOf(contract).properties ?? {}).flatMap(([name, { type }]) =>
      type === "array" ? [[name, []]] : [],
    ),
  );
