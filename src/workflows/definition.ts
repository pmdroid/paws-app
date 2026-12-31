import { z } from "zod";
import { BLOCK, ISSUE } from "../issue-flows";
import { Changed, handed, Merged, type Contract, type Step, type Trigger } from "../plugins";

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
}>;

export const list = (ref: string | readonly string[]) =>
  typeof ref === "string" ? [ref] : [...ref];
/* Invariant: The way of an optional step that failed. Every other way is a choice of the step. */
export const FAILED = "failed";
export const ways = (when: string | readonly string[] = []) =>
  list(when).map((one) => {
    const [name = "", choice = ""] = one.split(".");
    return { step: name, choice };
  });
/* Invariant: The steps that have to end before this one can start. */
export const before = (step: Definition["steps"][string]) => [
  ...new Set([
    ...Object.values(step.takes).flatMap(list),
    ...ways(step.when).map((way) => way.step),
  ]),
];

const OWN = /^paws\//;

/* Invariant: Every step that rests on this one, directly or through others. */
export function after(definition: Definition, id: string): string[] {
  const found = new Set([id]);
  for (let moved = true; moved;) {
    moved = false;
    for (const [one, step] of Object.entries(definition.steps))
      if (!found.has(one) && before(step).some((need) => found.has(need))) moved = !!found.add(one);
  }
  found.delete(id);
  return [...found];
}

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
    const checked = (part.settings ?? z.strictObject({})).safeParse(own.with);
    if (!checked.success) say(words(checked.error));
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
      !Object.values(part.takes).some(({ contract }) => contract.approves)
    )
      say(`${own.use} changes something outside of Paws, so it has to take something approved.`);
    for (const { step: from, choice } of ways(own.when)) {
      const source = steps[from];
      const about = source && kit.steps.get(source.use);
      const settings = about && (about.settings ?? z.strictObject({})).safeParse(source.with);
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
/* Invariant: The four steps of an issue stand in a flow for issues, once each and in this order, and nowhere else. */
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
  for (const [id, step] of Object.entries(steps)) {
    const place = line.indexOf(id);
    for (const need of before(step).filter((one) => line.slice(0, 3).includes(one)))
      if (line.indexOf(need) !== place - 1)
        found.push(`${id}: for now it can only follow the merge, not ${need}.`);
  }
  return found;
}

/* Invariant: A decision can show whatever a step gives. */
export const Anything = "anything";
const fits = (port: Contract, from: string) =>
  port.name === from || (port.name === Anything && !from.startsWith("approved "));
