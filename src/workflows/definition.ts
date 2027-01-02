import { z } from "zod";
import { BLOCK, list } from "../core";
import { after, before, FAILED, ISSUE, ways } from "../issue-flows";
import {
  Changed,
  handed,
  isPlain,
  lineProblem,
  Merged,
  type Contract,
  type Step,
  type Trigger,
} from "../plugins";
import { checkedSettings } from "./model-pick";

export { after, before, FAILED, list, ways };
export const DECISION = "paws/decision";

/* Invariant: One file in the configuration repository. */
const ID = /^[a-z][a-z0-9-]{0,29}$/;
const Plain = z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]);
const Settings = z
  .record(z.string().max(100), z.union([Plain, z.record(z.string(), Plain)]))
  .default({});
const Use = z.string().regex(/^[a-z0-9-]+\/[a-z0-9-]+$/);

const Way = z.string().regex(/^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/);

export const Definition = z.strictObject({
  title: z.string().min(1).max(100),
  /* Invariant: Any of these starts a run. All have to give the same contract. */
  trigger: z
    .array(z.strictObject({ use: Use, with: Settings }))
    .min(1)
    .max(5),
  steps: z
    .record(
      z.string().regex(ID),
      z.strictObject({
        use: Use,
        /* Invariant: The name of this step in this workflow. */
        title: z.string().min(1).max(80).optional(),
        /* Invariant: Other words for states that the step declares. What a state means and who has to act stay. */
        says: z.record(z.string().max(30), z.string().min(1).max(120)).optional(),
        with: Settings,
        /* Invariant: A port gets what an earlier step gave, or what the trigger gave. */
        takes: z
          .record(z.string(), z.union([z.string(), z.array(z.string()).min(1).max(20)]))
          .default({}),
        /* Invariant: `step.choice`: runs only when that step went this way. With a list, any of them is enough. */
        when: z.union([Way, z.array(Way).min(1).max(5)]).optional(),
        /* Invariant: A failure doesn't hold up the run. */
        optional: z.boolean().default(false),
      }),
    )
    .refine((steps) => Object.keys(steps).length <= 30, "At most 30 steps."),
  repositories: z.array(z.string()).max(50).default([]),
});
export type Definition = z.output<typeof Definition>;

/* Invariant: Everything that the installed plugins and Paws itself offer, by `plugin/name`. */
export type Kit = Readonly<{
  triggers: ReadonlyMap<string, Trigger>;
  steps: ReadonlyMap<string, Step>;
  /* Invariant: Steps of a plugin that still misses a setting. They are known, and can't run. */
  unset?: ReadonlySet<string>;
}>;

const OWN = /^paws\//;
/* Invariant: Only an admin can change it, by installing the plugin, turning it on or saving its settings. */
export const missesPlugin = ({ steps, unset }: Kit, use: string) =>
  !OWN.test(use) && (!steps.has(use) || unset?.has(use) === true);

export const words = (error: z.ZodError, whole = "with") =>
  error.issues.map(({ path, message }) => `${path.join(".") || whole}: ${message}`).join(" ");

/* Invariant: A decision gives back what it showed, now approved by a person. */
export const givesOf = (kit: Kit, definition: Definition, id: string): string | null => {
  if (id === "trigger") {
    const { use } = definition.trigger[0]!;
    const gives = kit.triggers.get(use)?.gives;
    return gives ? (use === ISSUE ? handed(gives) : gives.name) : null;
  }
  const own = definition.steps[id];
  const step = own && kit.steps.get(own.use);
  if (!own || !step) return null;
  if (own.use !== "paws/decision") return step.gives.name;
  const shows = own.takes.show;
  const from = typeof shows === "string" ? givesOf(kit, definition, shows) : null;
  return from && `approved ${from.replace(/^handed /, "")}`;
};

/* Invariant: Run when a file is read, and again when a plugin changes. The builder shows the same words. */
export function problems(kit: Kit, definition: Definition): string[] {
  const { steps } = definition;
  const found: string[] = [];
  const gives = new Set<string>();
  for (const { use, with: settings } of definition.trigger) {
    const trigger = kit.triggers.get(use);
    if (!trigger) found.push(`No installed plugin has the trigger ${use}.`);
    else {
      gives.add(trigger.gives.name);
      const checked = (trigger.settings ?? z.strictObject({})).safeParse(settings);
      if (!checked.success) found.push(`${use}: ${words(checked.error)}`);
    }
  }
  if (gives.size > 1) found.push(`The triggers give different things: ${[...gives].join(", ")}.`);

  if (Object.hasOwn(steps, "trigger")) return [...found, "trigger: this name is taken."];
  /* Why: A circle never ends, so look for it before anything follows the lines. */
  const left = new Map(Object.entries(steps).map(([id, one]) => [id, before(one)]));
  for (let moved = true; moved;) {
    moved = false;
    for (const [id, needs] of left)
      if (needs.every((need) => !left.has(need))) moved = left.delete(id);
  }
  if (left.size)
    return [...found, `These steps wait for each other: ${[...left.keys()].join(", ")}.`];

  for (const [id, own] of Object.entries(steps)) {
    const say = (text: string) => found.push(`${id}: ${text}`);
    const part = kit.steps.get(own.use);
    if (!part) {
      say(`No installed plugin has the step ${own.use}.`);
      continue;
    }
    const { checked, wrong } = checkedSettings(part, own.with);
    if (wrong) say(wrong);
    if (!checked.success) say(words(checked.error));
    if (own.title !== undefined && !isPlain(own.title)) say("its title has to be plain text.");
    for (const [name, line] of Object.entries(own.says ?? {})) {
      const { states = {} } = part;
      const odd = Object.hasOwn(states, name) ? lineProblem(states[name]!, line) : null;
      if (!Object.hasOwn(states, name)) say(`${own.use} has no state ${name}.`);
      else if (odd) say(`what it says for ${name} ${odd}.`);
    }
    for (const name of Object.keys(own.takes))
      if (!Object.hasOwn(part.takes, name)) say(`${own.use} has no input ${name}.`);
    for (const [name, port] of Object.entries(part.takes)) {
      const refs = own.takes[name] === undefined ? [] : list(own.takes[name]);
      if (!refs.length && !port.many) say(`the input ${name} is empty.`);
      if (Array.isArray(own.takes[name]) && !port.many)
        say(`the input ${name} takes only one, without a list.`);
      for (const ref of refs) {
        const from = givesOf(kit, definition, ref);
        /* Why: Without its plugin a step gives nothing, and the lines above already say so. */
        const known = ref === "trigger" || Object.hasOwn(steps, ref);
        if (!known) say(`there is no step ${ref}.`);
        else if (!from) continue;
        else if (from.startsWith("handed ") && port.contract.approves) {
          if (own.use !== "paws/implement" || from !== `handed ${port.contract.approves}`)
            say(`${name} needs a person's yes. Handing over an issue only starts the work.`);
        } else if (!fits(port.contract, from.replace(/^handed /, "")))
          say(`${name} needs ${port.contract.name}, but ${ref} gives ${from}.`);
        /* Security: The person has to choose exactly this way, and not only decide something. */
        else if (
          port.contract.approves &&
          !(own.when && ways(own.when).every(({ step }) => step === ref))
        )
          say(`it needs "when: ${ref}." with the choice that runs it.`);
      }
    }
    if (
      part.outside &&
      !OWN.test(own.use) &&
      !Object.entries(part.takes).some(
        ([name, { contract }]) => contract.approves && own.takes[name] !== undefined,
      )
    )
      say(`${own.use} changes something outside of Paws, so it has to take something approved.`);
    for (const { step: from, choice } of ways(own.when)) {
      const source = steps[from];
      const about = source && kit.steps.get(source.use);
      const settings = about && checkedSettings(about, source.with).checked;
      const choices = settings?.success ? (about?.choices?.(settings.data) ?? []) : [];
      if (choices.includes(FAILED)) say(`${from} can't have a choice named ${FAILED}.`);
      else if (choice === FAILED && source) {
        if (!source.optional) say(`${from} has to be optional, or the run stops when it fails.`);
      } else if (!choices.includes(choice)) say(`${from} has no choice ${choice}.`);
    }
  }
  /* Invariant: Before the merge, a fix can bring a new commit, and every step after it runs again. */
  const of = (name: string) =>
    Object.keys(steps).filter((one) => givesOf(kit, definition, one) === name);
  const final = new Set(of(Merged.name).flatMap((one) => after(definition, one)));
  for (const id of new Set(of(Changed.name).flatMap((one) => after(definition, one)))) {
    const { use } = steps[id]!;
    if (kit.steps.get(use)?.outside && !OWN.test(use) && !final.has(id))
      found.push(`${id}: the commit can still change here. Put it after the merge.`);
  }
  return found;
}
/* Invariant: The four steps of an issue stand in a flow for issues, once each and in this order, and nowhere else. A step of
 * another kind can hold up the pull request or the merge, and nothing can stand in for one of the four.
 */
export function outOfBlock({ steps, trigger }: Definition): string[] {
  const ids = BLOCK.map((use) => Object.keys(steps).filter((id) => steps[id]!.use === use));
  if (ids.every((one) => !one.length) && !trigger.some(({ use }) => use === ISSUE)) return [];
  if (ids.some((one) => one.length !== 1))
    return [`For now a flow needs each of these once: ${BLOCK.join(", ")}.`];
  const line = ids.flat();
  const found = line
    .filter((id) => steps[id]!.optional)
    .map((id) => `${id}: a flow for issues can't go on without it, so it can't be optional.`);
  if (trigger.some(({ use }) => use !== ISSUE))
    found.push(`${line[0]}: it works on an issue, so the trigger has to be ${ISSUE}.`);
  for (const [place, id] of line.entries()) {
    const { takes, when } = steps[id]!;
    const last = line[place - 1];
    if (
      last &&
      Object.values(takes)
        .flatMap(list)
        .some((from) => from !== last)
    )
      found.push(`${id}: it takes what ${last} gives, and nothing else.`);
    /* Why: Closeout starts in the same moment in which the agent ends, and a commit that nobody checked is no use to anybody. */
    if (place === 1 && when !== undefined)
      found.push(`${id}: Closeout always starts right after the agent. Ask after ${id} instead.`);
  }
  return found;
}

/* Invariant: A decision can show whatever a step gives. */
export const Anything = "anything";
const fits = (port: Contract, from: string) =>
  port.name === from || (port.name === Anything && !from.startsWith("approved "));
