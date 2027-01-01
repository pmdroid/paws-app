import { z } from "zod";
import { storable } from "../core";
import { redactAgentText } from "../runner-protocol";
import { VM_LIFECYCLE_FAILURES, VM_LIFECYCLE_STAGES, type VmWords } from "./api";
import type { FactKind, FactValues, HasToAct, StepState, StepStates } from "./workflow-parts";

/* Invariant: The one place that says which words a step or a VM may use, and that turns them into finished ones. */
const MOST = { states: 12, line: 120, detail: 500, facts: 10, name: 60 } as const;
const IN_A_LINE: readonly FactKind[] = ["count", "public", "name"];
/* Security: Everything else stays inside Paws. */
const MAY_LEAVE: readonly FactKind[] = ["count", "public"];
const ALL: readonly FactKind[] = [...IN_A_LINE, "text"];

const words = {
  line: z.string().min(1).max(MOST.line),
  outside: z.string().min(1).max(MOST.line).optional(),
  detail: z.string().min(1).max(MOST.detail).optional(),
  facts: z
    .record(
      z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/),
      z.enum(["count", "public", "name", "text"]),
    )
    .refine((facts) => Object.keys(facts).length <= MOST.facts, `At most ${MOST.facts} facts.`)
    .optional(),
};
const toAct = {
  who: z.enum(["starter", "team", "admin", "outside"]),
  act: z.enum(["plugin-settings", "connections", "open-run"]).optional(),
};
export const StepStatesForm = z
  .record(
    z.string().regex(/^[a-z][a-z0-9_]{0,29}$/),
    z.discriminatedUnion("means", [
      z.strictObject({ means: z.enum(["working", "waiting", "result"]), ...words }),
      z.strictObject({
        ...{ means: z.enum(["person", "problem"]), ...words, ...toAct },
      }),
    ]),
  )
  .refine((states) => Object.keys(states).length <= MOST.states, `At most ${MOST.states} states.`);

export const VmWordsForm = z.strictObject({
  stages: z.partialRecord(z.enum(VM_LIFECYCLE_STAGES), words.line).optional(),
  failures: z
    .partialRecord(
      z.enum(VM_LIFECYCLE_FAILURES),
      z.strictObject({
        line: words.line,
        who: toAct.who.optional(),
        act: z.enum(["plugin-settings", "connections"]).optional(),
      }),
    )
    .optional(),
});

const LINK = /[a-z][a-z0-9+.-]*:\/\/\S*|www\.\S*|\]\(\S*/gi;
/* Security: Also the characters that turn the direction of a text around, so a line can't look like another one. Half of a
 * character is none, and the database refuses it in a saved run.
 */
const UNPLAIN = /[@\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/gu;
const PLAIN = "can only be plain text, without line breaks, links, @ or secrets";

/* Security: A line can go to places that make links and mentions out of it. */
export const isPlain = (text: string) =>
  text.search(LINK) < 0 && text.search(UNPLAIN) < 0 && redactAgentText(text) === text;

const HOLE = /\{([a-zA-Z][a-zA-Z0-9_]{0,63})\}/g;
const holes = (text: string) => [...text.matchAll(HOLE)].map(([, name]) => name!);
type Facts = Readonly<Record<string, FactKind>>;
const kindOf = (facts: Facts, name: string) => (Object.hasOwn(facts, name) ? facts[name]! : null);
const only = (text: string, facts: Facts, kinds: readonly FactKind[]) =>
  holes(text).every((name) => kinds.includes(kindOf(facts, name)!));

function textProblem(text: string, facts: Facts, kinds: readonly FactKind[]): string | null {
  if (!isPlain(text)) return PLAIN;
  const unknown = holes(text).find((name) => !kindOf(facts, name));
  if (unknown) return `has {${unknown}}, which isn't one of its facts`;
  if (/[{}]/.test(text.replace(HOLE, ""))) return "has a { or } that belongs to no fact";
  const wrong = holes(text).find((name) => !kinds.includes(kindOf(facts, name)!));
  return wrong ? `can't show {${wrong}}, because it is a "${kindOf(facts, wrong)}"` : null;
}

/* Invariant: Null when a workflow file may say `line` for this state. */
export const lineProblem = ({ facts = {} }: StepState, line: string) =>
  textProblem(line, facts, IN_A_LINE);

/* Security: The line that may leave Paws, or null when it would name something private. */
export function lineOutside({ line, outside = line, facts = {} }: StepState): string | null {
  return only(outside, facts, MAY_LEAVE) ? outside : null;
}

/* Security: An admin reads these words before the install, so they have to be right there and not only while a step runs. */
export function statesProblem(states: StepStates, hasCode: boolean): string | null {
  for (const [name, state] of Object.entries(states)) {
    const { means, line, outside, detail, facts = {} } = state;
    const fixed = name === "running" ? "working" : name === "asking" ? "person" : null;
    if (fixed && (means !== fixed || Object.keys(facts).length))
      return `its state "${name}" has to mean "${fixed}" and has no facts`;
    if (hasCode && means === "person")
      return `its state "${name}" asks a person, which a step with code of its own can't do`;
    for (const [where, text, kinds] of [
      ["line", line, IN_A_LINE],
      ["outside line", outside, MAY_LEAVE],
      ["detail", detail, ALL],
    ] as const) {
      const wrong = text === undefined ? null : textProblem(text, facts, kinds);
      if (wrong) return `the ${where} of its state "${name}" ${wrong}`;
    }
  }
  return null;
}

/* Security: An admin reads these lines before the install. They have no facts, so a line can only say what the admin saw. */
export function vmWordsProblem({ stages = {}, failures = {} }: VmWords): string | null {
  for (const [name, line] of Object.entries(stages)) {
    const wrong = textProblem(line, {}, []);
    if (wrong) return `the line of the stage "${name}" ${wrong}`;
  }
  for (const [name, { line, who, act }] of Object.entries(failures)) {
    const wrong = textProblem(line, {}, []);
    if (wrong) return `the line of the failure "${name}" ${wrong}`;
    if (act && !who) return `the failure "${name}" has a button but doesn't say who has to act`;
  }
  return null;
}

/* Invariant: Finished words. Whoever reads them needs no plugin. */
export type Spoken = Readonly<{
  state: string;
  means: StepState["means"];
  line: string;
  detail: string | null;
  /* Security: The only words that may leave Paws. `outsideFile` are those of the workflow file, which an admin allows apart. */
  outside: string | null;
  outsideFile: string | null;
  who: HasToAct["who"] | null;
  act: NonNullable<HasToAct["act"]> | null;
}>;

const cut = (text: string, most: number) =>
  text.length <= most ? text : `${storable(text, most - 1).trimEnd()}…`;
const lineOf = (text: string) =>
  text.replace(LINK, " ").replace(UNPLAIN, " ").replace(/\s+/g, " ").trim();

/* Security: The plugin gives these while it runs, often from a page or a service outside. */
function valueOf(kind: FactKind, value: unknown, secrets: readonly string[]) {
  if (kind === "count") return Number.isSafeInteger(value) && Number(value) >= 0 ? value : null;
  if (typeof value !== "string") return null;
  const safe = redactAgentText(storable(value), secrets);
  return kind === "text" ? cut(safe, MOST.detail) : cut(lineOf(safe), MOST.name) || "…";
}

/* Invariant: What a state says with these facts. Text instead of words is why it can't be said. */
export function wordsOf(
  states: StepStates,
  name: string,
  given: unknown,
  { says, secrets = [] }: Readonly<{ says?: string | undefined; secrets?: readonly string[] }> = {},
): { words: Spoken; facts: FactValues } | string {
  const state = Object.hasOwn(states, name) ? states[name]! : null;
  if (!state) return `The step has no state "${name}".`;
  const { facts: kinds = {}, line, detail, means } = state;
  const facts = new Map<string, string | number>();
  const values = { ...(given as Readonly<Record<string, unknown>> | undefined) };
  const unknown = Object.keys(values).find((one) => !kindOf(kinds, one));
  if (unknown !== undefined) return `The state "${name}" has no fact "${unknown}".`;
  for (const [fact, kind] of Object.entries(kinds)) {
    const value = valueOf(kind, values[fact], secrets);
    if (value === null) return `The fact "${fact}" of the state "${name}" isn't a "${kind}".`;
    facts.set(fact, value as string | number);
  }
  const filled = (text: string) =>
    redactAgentText(
      text.replace(HOLE, (_, fact: string) => String(facts.get(fact))),
      secrets,
    );
  /* Security: Two values beside each other can make a link that neither of them is. */
  const plain = (text: string) => cut(lineOf(filled(text)), MOST.line) || "…";
  /* Why: An update of the plugin can change the facts under a file that is still running. */
  const own = says !== undefined && !lineProblem(state, says) ? says : null;
  const leaves = lineOutside(state);
  const { who = null, act = null } = "who" in state ? state : {};
  return {
    words: {
      ...{ state: name, means, line: plain(own ?? line), who, act },
      detail: detail === undefined ? null : cut(filled(detail), MOST.detail),
      outside: leaves === null ? null : plain(leaves),
      outsideFile: own !== null && only(own, kinds, MAY_LEAVE) ? plain(own) : null,
    },
    facts: Object.fromEntries([...facts].filter(([fact]) => kinds[fact] !== "text")),
  };
}
