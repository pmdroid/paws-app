import { createHash } from "node:crypto";
import Ajv2020 from "ajv/dist/2020";
import { z } from "zod";
import {
  HELPER_SETTINGS,
  isPlain,
  PAGE_ICONS,
  statesProblem,
  StepStatesForm,
  type CheckNeed,
  type Extension,
  type ExtensionEventName,
  type ExtensionNeed,
  type JsonValue,
  type Need,
  type PluginSettingsDeclaration,
  type StepStates,
  type WorkflowKit,
} from "../plugins";

export const MAX_SKILLS = 20;
export const MAX_SKILL_BYTES = 1024 * 1024;

const EVENTS: Readonly<Record<ExtensionEventName, true>> = {
  "branch.checked": true,
  "review.completed": true,
  "status.changed": true,
};
const CHECK_NEEDS: Readonly<Record<CheckNeed, true>> = {
  browser: true,
  evidence: true,
  compare: true,
  progress: true,
  agentEvidence: true,
  changes: true,
  reviews: true,
  programs: true,
};
const STEP_NEEDS: Readonly<Record<Need, true>> = {
  work: true,
  quality: true,
  change: true,
  helper: true,
};
const NEEDS: Readonly<Record<ExtensionNeed, true>> = {
  ...CHECK_NEEDS,
  ...STEP_NEEDS,
  data: true,
  issues: true,
  signals: true,
  workflows: true,
  "tools.write": true,
  requests: true,
};

const schema = z.record(z.string(), z.json());
const field = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/);
const words = (most: number) => z.string().trim().min(1).max(most);
const unique = <T>(of: (entry: T) => string) =>
  [(entries: T[]) => new Set(entries.map(of)).size === entries.length, "A name repeats."] as const;

export const isSkillPath = (path: string) =>
  path.length <= 200 &&
  /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(path) &&
  !path.split("/").some((part) => part === "." || part === ".." || part.toLowerCase() === ".git");

const partName = z.string().regex(/^[a-z][a-z0-9-]{0,29}$/);
const contractName = z
  .string()
  .regex(/^(?:(?:approved|handed|passed) )?[a-z][a-z0-9-]{0,49}@\d{1,4}$/);
const byName = unique<{ name: string }>(({ name }) => name);

const isInside = (file: { path: string }, folder: { path: string }) =>
  file.path.toLowerCase().startsWith(`${folder.path.toLowerCase()}/`);

/* Invariant: What an extension holds, so an admin approves it and Paws shows it without running the package. */
export const ExtensionManifest = {
  events: z
    .array(z.enum(Object.keys(EVENTS) as [ExtensionEventName, ...ExtensionEventName[]]))
    .max(16)
    .refine(...unique<string>(String))
    .optional(),
  agent: z
    .strictObject({
      tools: z
        .array(
          z.strictObject({
            name: z.string().regex(/^[a-z][a-z0-9_-]{0,36}$/),
            description: words(1024),
            changes: z.literal(true).optional(),
          }),
        )
        .max(16)
        .refine(...unique<{ name: string }>(({ name }) => name)),
      skills: z
        .array(
          z.strictObject({
            name: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/),
            files: z
              .array(
                z.strictObject({
                  path: z.string().refine(isSkillPath, "It points outside the skill's folder."),
                  size: z.number().int().nonnegative(),
                  sha256: z.string().regex(/^[a-f0-9]{64}$/),
                }),
              )
              .min(1)
              .max(200)
              .refine(
                (files) => files.some(({ path }) => path === "SKILL.md"),
                "It has no SKILL.md.",
              )
              .refine(...unique<{ path: string }>(({ path }) => path.toLowerCase()))
              .refine(
                (files) => !files.some((file) => files.some((other) => isInside(other, file))),
                "One name is both a file and a folder.",
              ),
          }),
        )
        .max(MAX_SKILLS)
        .refine(...unique<{ name: string }>(({ name }) => name))
        .refine(
          (skills) =>
            skills.flatMap(({ files }) => files).reduce((sum, { size }) => sum + size, 0) <=
            MAX_SKILL_BYTES,
          "They are larger than 1 MiB together.",
        ),
      servers: z.literal(true).optional(),
    })
    .optional(),
  data: z
    .array(
      z.strictObject({
        name: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
        version: z.number().int().min(1).max(1_000_000),
        schema,
        keepDays: z.number().int().min(1).max(3650).optional(),
      }),
    )
    .min(1)
    .max(10)
    .refine(...unique<{ name: string }>(({ name }) => name))
    .optional(),
  page: z
    .strictObject({
      title: words(40),
      icon: z.enum(PAGE_ICONS),
      shows: z.string(),
      columns: z
        .array(field)
        .min(1)
        .max(8)
        .refine(...unique<string>(String)),
      filters: z
        .array(field)
        .max(5)
        .refine(...unique<string>(String))
        .optional(),
      sort: z.strictObject({ by: field, order: z.enum(["up", "down"]) }).optional(),
      adminOnly: z.literal(true).optional(),
      buttons: z
        .array(
          z.strictObject({
            id: field,
            label: words(40),
            question: words(400).optional(),
            form: schema.optional(),
            when: z.record(field, z.union([z.string(), z.number(), z.boolean()])).optional(),
            adminOnly: z.literal(true).optional(),
          }),
        )
        .max(5)
        .refine(...unique<{ id: string }>(({ id }) => id))
        .optional(),
    })
    .optional(),
  request: z.literal(true).optional(),
  requests: z.literal(true).optional(),
  health: z.literal(true).optional(),
  details: z.literal(true).optional(),
  workflows: z
    .strictObject({
      triggers: z
        .array(
          z.strictObject({
            ...{ name: partName, title: words(80), gives: contractName },
            settings: schema.optional(),
          }),
        )
        .max(20)
        .refine(...byName),
      steps: z
        .array(
          z.strictObject({
            ...{ name: partName, title: words(80), gives: contractName },
            takes: z
              .array(z.strictObject({ name: field, contract: contractName, many: z.boolean() }))
              .max(10)
              .refine(...byName),
            needs: z
              .array(z.enum(["work", "quality", "change", "helper"]))
              .max(4)
              .refine(...unique<string>(String)),
            by: z.enum(["code", "helper", "agent"]),
            outside: z.literal(true).optional(),
            states: StepStatesForm.optional(),
            settings: schema.optional(),
          }),
        )
        .max(50)
        .refine(...byName),
    })
    .refine(({ triggers, steps }) => triggers.length + steps.length > 0, "It has no part.")
    .optional(),
  repositoryEvent: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,63}$/)
    .optional(),
};
const Parts = z.strictObject(ExtensionManifest);
export type ExtensionManifestParts = z.infer<typeof Parts>;
export const extensionPartNames = Object.keys(
  ExtensionManifest,
) as readonly (keyof ExtensionManifestParts)[];

const SHOWN_AS = ["time", "link", "work"] as const;
export type FieldKind = "text" | "choice" | "boolean" | "number" | (typeof SHOWN_AS)[number];
type Field = Readonly<Record<string, unknown>>;

/* Why: The one place that says how a value is shown and drawn in a form. Null is a value that a page can't show. */
export function fieldKind(value: unknown): FieldKind | null {
  if (typeof value !== "object" || value === null) return null;
  const { type, shows, enum: choices, oneOf } = value as Field;
  const as = SHOWN_AS.find((one) => one === shows);
  if (as) return as;
  if (Array.isArray(choices) || Array.isArray(oneOf)) return "choice";
  if (type === "string") return "text";
  if (type === "boolean") return "boolean";
  return type === "number" || type === "integer" ? "number" : null;
}

const fieldsOf = (from: Readonly<Record<string, unknown>>) =>
  (from.properties ?? {}) as Readonly<Record<string, unknown>>;

const isObject = (from: Readonly<Record<string, unknown>>) =>
  from.type === "object" && from.additionalProperties === false;

function compiles(from: Readonly<Record<string, unknown>>) {
  try {
    const validate = new Ajv2020({ strict: false }).compile(from);
    return !("$async" in validate);
  } catch {
    return false;
  }
}

function pageProblem(page: NonNullable<ExtensionManifestParts["page"]>, shown: Field) {
  const fields = fieldsOf(shown);
  const kind = (name: string) => (Object.hasOwn(fields, name) ? fieldKind(fields[name]) : null);
  const column = [...page.columns, ...(page.sort ? [page.sort.by] : [])].find(
    (name) => !kind(name),
  );
  if (column) return `Its page has no value to show for "${column}".`;
  const filter = page.filters?.find((name) => !["choice", "boolean"].includes(kind(name) ?? ""));
  if (filter) return `Its page can only filter by a choice or a yes or no, not by "${filter}".`;
  for (const { id, form, when = {} } of page.buttons ?? []) {
    const unknown = Object.keys(when).find((name) => !kind(name));
    if (unknown) return `The button "${id}" asks for "${unknown}", which its rows don't have.`;
    if (!form) continue;
    const odd = Object.entries(fieldsOf(form)).find(([, value]) =>
      [null, "work"].includes(fieldKind(value)),
    );
    if (!isObject(form) || !compiles(form) || odd)
      return `The form of the button "${id}" has a field that Paws can't draw${odd ? `: "${odd[0]}"` : ""}.`;
  }
  return null;
}

/* Security: Paws reads these settings before it accepts a report, so a plugin without them could start work without limits. */
const SIGNAL_SETTINGS = ["start", "start_as", "max_per_day"];

function signalsProblem(
  needsSignals: boolean,
  settings: PluginSettingsDeclaration | undefined,
  { events, details, repositoryEvent }: ExtensionManifestParts,
) {
  if (repositoryEvent && !(needsSignals && events?.includes("branch.checked")))
    return "Only an extension that needs signals and listens to branch.checked can have a repositoryEvent.";
  if (!needsSignals)
    return details ? "Only an extension that needs signals can have details." : null;
  const fields = fieldsOf(settings?.schema ?? {});
  return settings?.scope === "workspace" && SIGNAL_SETTINGS.every((id) => Object.hasOwn(fields, id))
    ? null
    : "An extension that needs signals has the workspace settings start, start_as and max_per_day.";
}

/* Security: Each server has its own address and its own secret, so one can't get the secret of another. */
function serversProblem(settings: PluginSettingsDeclaration | undefined) {
  const lists = new Set((settings?.secrets ?? []).map(({ per }) => per));
  const list = lists.size === 1 ? [...lists][0] : undefined;
  return settings?.scope === "workspace" && list
    ? null
    : "An extension with servers needs one workspace setting that lists them, and a secret for each entry of it.";
}

/* Security: Only Paws gives what a person approved and what passed Closeout. A plugin with such a step could get around both. */
const RESERVED = /^(?:approved|handed|passed) |^merged@/;

function workflowsProblem(needs: readonly string[], { workflows }: ExtensionManifestParts) {
  const { triggers = [], steps = [] } = workflows ?? {};
  if (needs.includes("workflows") !== triggers.length > 0)
    return "An extension that starts workflows needs workflows and lists its triggers, both or neither.";
  const used = new Set<string>(steps.flatMap((step) => step.needs));
  if (Object.keys(STEP_NEEDS).some((need) => needs.includes(need) !== used.has(need)))
    return "An extension needs exactly what its workflow steps read, such as work or change.";
  const taken = [...triggers, ...steps].find(({ gives }) => RESERVED.test(gives));
  if (taken) return `Only Paws itself can give ${taken.gives}, not "${taken.name}".`;
  /* Security: These words can go to places outside that make links and mentions out of them. */
  for (const { name, title, by, states = {}, settings = {} } of steps) {
    if (!isPlain(title)) return `The title of the step "${name}" has to be plain text.`;
    const wrong = statesProblem(states as StepStates, by === "code");
    if (wrong) return `The step "${name}" can't be added: ${wrong}.`;
    /* Invariant: In a workflow file these three always say which model a step asks. */
    const own = HELPER_SETTINGS.find((one) => Object.hasOwn(fieldsOf(settings), one));
    if (own) return `Only Paws itself reads the setting ${own}, so "${name}" can't have it.`;
  }
  const wild = steps.find(
    ({ outside, takes }) =>
      outside && !takes.some(({ contract }) => contract.startsWith("approved ")),
  );
  return wild
    ? `The step "${wild.name}" changes something outside of Paws, so it has to take something approved.`
    : null;
}

/* Security: An admin approves what the manifest says, so its parts and its needs have to agree. */
export function extensionPartsProblem(
  id: string,
  needs: readonly string[],
  hasCheck: boolean,
  programs: number,
  settings: PluginSettingsDeclaration | undefined,
  parts: ExtensionManifestParts,
): string | null {
  const { events, agent, data, page, request, requests, workflows } = parts;
  const unknown = needs.filter((need) => !Object.hasOwn(NEEDS, need));
  if (unknown.length || new Set(needs).size !== needs.length)
    return `An extension can only need ${Object.keys(NEEDS).join(", ")}, each once.${unknown.length ? ` This one asks for ${unknown.join(", ")}.` : ""}`;
  const tools = agent?.tools ?? [];
  const other = data ?? page ?? request ?? requests ?? workflows ?? agent?.servers;
  if (!hasCheck && !events?.length && !tools.length && !agent?.skills.length && !other)
    return "An extension needs at least one part, such as a check, a tool or a page.";
  if (!hasCheck && needs.some((need) => Object.hasOwn(CHECK_NEEDS, need)))
    return `Only a check can use ${new Intl.ListFormat("en").format(Object.keys(CHECK_NEEDS))}.`;
  if (needs.includes("programs") !== programs > 0)
    return "A check that runs programs needs programs and lists them under tools, both or neither.";
  if (needs.includes("data") !== (data !== undefined))
    return "An extension that keeps data needs data and lists its collections, both or neither.";
  if (needs.includes("requests") !== (requests !== undefined))
    return "An extension that answers requests from outside needs requests and has that function, both or neither.";
  const flows = workflowsProblem(needs, parts);
  if (flows) return flows;
  const signals = signalsProblem(needs.includes("signals"), settings, parts);
  if (signals) return signals;
  const servers = agent?.servers ? serversProblem(settings) : null;
  if (servers) return servers;
  const changes = tools.some((tool) => tool.changes);
  if (changes !== needs.includes("tools.write"))
    return "An extension with a tool that changes something needs tools.write, and no other one does.";
  const long = tools.find(({ name }) => `${id}__${name}`.length > 40);
  if (long) return `The tool name ${id}__${long.name} is longer than 40 characters.`;
  const broken = data?.find((entry) => !isObject(entry.schema) || !compiles(entry.schema));
  if (broken) return `The rows of "${broken.name}" need a strict object as their schema.`;
  if (!page) return null;
  const shown = data?.find(({ name }) => name === page.shows);
  return shown
    ? pageProblem(page, shown.schema)
    : `Its page shows "${page.shows}", which isn't one of its collections.`;
}

const holds = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const others = (value: Readonly<Record<string, unknown>>, known: readonly string[]) =>
  Object.keys(value).filter((name) => !known.includes(name));

const HOLDS: Readonly<Record<string, readonly string[]>> = {
  "The extension": [
    ...["definition", "check", "on", "agent", "data", "page", "request"],
    ...["requests", "health", "details", "workflows"],
  ],
  "Its definition": [
    ...["kind", "name", "apiVersion", "implementationVersion", "needs"],
    ...["configSchema", "settings", "hosts", "tools", "worksWith", "repositoryEvent"],
  ],
  "Its check": ["run"],
  "Its agent part": ["tools", "skills", "servers"],
  "Its servers": ["catalog", "call"],
  "Its workflows part": ["triggers", "steps"],
};

const isContract = (value: unknown) =>
  holds(value) &&
  typeof value.name === "string" &&
  holds(value.schema) &&
  typeof value.schema.safeParse === "function";
const STEP = ["title", "takes", "gives", "settings", "choices", "needs", "outside", "states"];
const WAYS = ["run", "ask", "agent"];
const Minutes = z.number().int().min(1).max(1440).optional();

function workflowShapeProblem(kit: Readonly<Record<string, unknown>>): string | null {
  const { triggers = {}, steps = {} } = kit;
  if (!holds(triggers) || !holds(steps)) return "Its triggers and steps have to be objects.";
  for (const [name, part] of Object.entries({ ...triggers, ...steps })) {
    const { gives, settings } = holds(part) ? part : ({} as Readonly<Record<string, unknown>>);
    if (!isContract(gives)) return `"${name}" has to name a contract that it gives.`;
    if (settings !== undefined && !(holds(settings) && typeof settings.safeParse === "function"))
      return `The settings of "${name}" have to be a zod object.`;
  }
  for (const [name, trigger] of Object.entries(triggers)) {
    const extra = others(trigger as Readonly<Record<string, unknown>>, [
      "title",
      "gives",
      "settings",
    ]);
    if (extra.length) return `The trigger "${name}" can't hold ${extra.join(", ")}.`;
  }
  for (const [name, one] of Object.entries(steps)) {
    const step = one as Readonly<Record<string, unknown>>;
    const extra = others(step, [...STEP, ...WAYS, "minutes"]);
    if (extra.length) return `The step "${name}" can't hold ${extra.join(", ")}.`;
    if (WAYS.filter((way) => step[way] !== undefined).length !== 1)
      return `The step "${name}" has to have one of run, ask and agent.`;
    if (step.run !== undefined && typeof step.run !== "function")
      return `The run of the step "${name}" isn't a function.`;
    if (step.minutes !== undefined && step.run === undefined)
      return `The step "${name}" has no run, so it can't have minutes.`;
    if (!Minutes.safeParse(step.minutes).success)
      return `The minutes of the step "${name}" have to be a whole number from 1 to 1440.`;
    for (const way of ["ask", "agent"]) {
      const part = step[way];
      if (part === undefined) continue;
      if (!holds(part) || typeof part.question !== "function" || typeof part.settle !== "function")
        return `The step "${name}" needs the functions question and settle.`;
    }
    if (
      !holds(step.takes) ||
      !Object.values(step.takes).every((p) => holds(p) && isContract(p.contract))
    )
      return `The inputs of the step "${name}" have to be made with one() or many().`;
  }
  return null;
}

/* Security: A part that Paws doesn't run must be refused. Otherwise an admin would think that it runs. */
export function extensionShapeProblem(plugin: Readonly<Record<string, unknown>>): string | null {
  const { definition, check, on, agent, data, page, workflows } = plugin;
  const { servers } = (holds(agent) ? agent : {}) as { servers?: unknown };
  const parts = { "The extension": plugin, "Its definition": definition };
  for (const [name, part] of Object.entries({
    ...parts,
    ...(check === undefined ? {} : { "Its check": check }),
    ...(agent === undefined ? {} : { "Its agent part": agent }),
    ...(servers === undefined ? {} : { "Its servers": servers }),
    ...(workflows === undefined ? {} : { "Its workflows part": workflows }),
  })) {
    if (!holds(part)) return `${name} isn't an object.`;
    const extra = others(part, HOLDS[name]!);
    if (extra.length) return `${name} can't hold ${extra.join(", ")}.`;
  }
  const { configSchema } = definition as { configSchema?: unknown };
  if ((check === undefined) !== (configSchema === undefined))
    return "A check needs a configSchema, and an extension without a check has none.";
  if (check !== undefined && typeof (check as { run?: unknown }).run !== "function")
    return "Its check has no function run.";
  for (const name of ["request", "requests", "health", "details"])
    if (plugin[name] !== undefined && typeof plugin[name] !== "function")
      return `Its ${name} isn't a function.`;
  const flows = workflows === undefined ? null : workflowShapeProblem(workflows as never);
  if (flows) return flows;
  if (servers !== undefined) {
    const { catalog, call } = servers as Readonly<Record<string, unknown>>;
    if (typeof catalog !== "function" || typeof call !== "function")
      return "Its servers need the functions catalog and call.";
  }
  if (on !== undefined) {
    if (!holds(on)) return "Its events aren't an object.";
    const odd = Object.keys(on).find(
      (name) => !Object.hasOwn(EVENTS, name) || typeof on[name] !== "function",
    );
    if (odd) return `Paws has no event "${odd}", or it has no function.`;
  }
  const { tools = {}, skills = {} } = (agent ?? {}) as { tools?: unknown; skills?: unknown };
  if (!holds(tools) || !holds(skills)) return "Its tools and skills have to be objects.";
  for (const [name, tool] of Object.entries(tools)) {
    if (!holds(tool) || typeof tool.call !== "function" || !holds(tool.input))
      return `The tool "${name}" needs a description, an input and a function call.`;
    const extra = others(tool, ["description", "input", "changes", "call"]);
    if (extra.length) return `The tool "${name}" can't hold ${extra.join(", ")}.`;
  }
  for (const [name, files] of Object.entries(skills))
    if (
      typeof files !== "string" &&
      !(holds(files) && Object.values(files).every((text) => typeof text === "string"))
    )
      return `The skill "${name}" has to be text or files with text.`;
  if (data !== undefined && !(Array.isArray(data) && data.every(holds)))
    return "Its data has to be a list of collections.";
  for (const entry of (data ?? []) as Readonly<Record<string, unknown>>[]) {
    const extra = others(entry, ["name", "version", "schema", "keepDays", "convert"]);
    if (extra.length) return `A collection can't hold ${extra.join(", ")}. Use collection().`;
    if (entry.convert !== undefined && typeof entry.convert !== "function")
      return "convert has to be a function.";
  }
  if (page === undefined) return null;
  if (!holds(page)) return "Its page isn't an object.";
  for (const [id, button] of Object.entries((page.buttons ?? {}) as object))
    if (!holds(button) || typeof button.run !== "function")
      return `The button "${id}" has no function run.`;
  return null;
}

const bytesOf = (text: string) => Buffer.from(text, "utf8");
export const skillFiles = (files: string | Readonly<Record<string, string>>) =>
  typeof files === "string" ? { "SKILL.md": files } : files;

const settingsOf = (settings: z.ZodObject | undefined) =>
  settings ? { settings: z.toJSONSchema(settings, { io: "input", unrepresentable: "any" }) } : {};

const workflowPartsOf = ({ triggers = {}, steps = {} }: WorkflowKit) => ({
  triggers: Object.entries(triggers).map(([name, { title, gives, settings }]) => ({
    ...{ name, title, gives: gives.name },
    ...settingsOf(settings),
  })),
  steps: Object.entries(steps).map(([name, step]) => ({
    ...{ name, title: step.title, gives: step.gives.name, needs: [...step.needs] },
    takes: Object.entries(step.takes).map(([port, { contract, many }]) => ({
      ...{ name: port, contract: contract.name, many },
    })),
    by: step.agent ? "agent" : step.ask ? "helper" : "code",
    ...(step.outside ? { outside: true } : {}),
    ...(step.states ? { states: step.states } : {}),
    ...settingsOf(step.settings),
  })),
});

/* Invariant: The manifest's words for the parts that the code holds. Building writes them, and loading compares them. */
export function partsOfExtension({
  definition: { repositoryEvent },
  on,
  agent,
  data,
  page,
  request,
  requests,
  health,
  details,
  workflows,
}: Extension): ExtensionManifestParts {
  const { tools = {}, skills = {}, servers } = agent ?? {};
  const { buttons, ...rest } = page ?? {};
  const parts = {
    ...(on ? { events: Object.keys(on).sort() } : {}),
    ...(agent
      ? {
          agent: {
            tools: Object.entries(tools).map(([name, { description, changes }]) => ({
              ...{ name, description },
              ...(changes ? { changes } : {}),
            })),
            skills: Object.entries(skills).map(([name, files]) => ({
              name,
              files: Object.entries(skillFiles(files)).map(([path, text]) => ({
                path,
                size: bytesOf(text).byteLength,
                sha256: createHash("sha256").update(bytesOf(text)).digest("hex"),
              })),
            })),
            ...(servers ? { servers: true } : {}),
          },
        }
      : {}),
    ...(data
      ? {
          data: data.map(({ name, version, schema: rows, keepDays }) => ({
            ...{ name, version, schema: rows as Record<string, JsonValue> },
            ...(keepDays === undefined ? {} : { keepDays }),
          })),
        }
      : {}),
    ...(page
      ? {
          page: {
            ...rest,
            ...(buttons
              ? {
                  buttons: Object.entries(buttons).map(([id, { run: _run, ...button }]) => ({
                    id,
                    ...button,
                  })),
                }
              : {}),
          },
        }
      : {}),
    ...(request ? { request: true } : {}),
    ...(requests ? { requests: true } : {}),
    ...(health ? { health: true } : {}),
    ...(details ? { details: true } : {}),
    ...(workflows ? { workflows: workflowPartsOf(workflows) } : {}),
    ...(repositoryEvent ? { repositoryEvent } : {}),
  };
  // Why: The manifest is JSON, so a key without a value must not make the two differ.
  return JSON.parse(JSON.stringify(parts));
}
