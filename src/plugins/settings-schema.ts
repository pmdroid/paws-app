import { z } from "zod";
import type {
  JsonValue,
  PluginSecretSlot,
  PluginSettingsDeclaration,
  PluginSettingsField,
} from "./api";

type Schema = Readonly<Record<string, JsonValue>>;
type Place = "form" | "setting" | "secret" | "field" | "choice" | "part" | "row" | "value";
type Meta = Readonly<Record<string, unknown>>;

/* Why: A package brings its own copy of this class, so instanceof can't recognise its errors. */
const SETTINGS_ERROR = Symbol.for("paws.plugin-settings-error");

class PluginSettingsError extends Error {
  readonly [SETTINGS_ERROR] = true;
}

export function isPluginSettingsError(value: unknown): value is Error {
  return value instanceof Error && SETTINGS_ERROR in value;
}

const text = (value: unknown): value is string => typeof value === "string" && !!value.trim();

function refuse(at: string, problem: string): never {
  throw new PluginSettingsError(
    `Plugin settings, ${at === "" ? "the whole form" : `"${at}"`}: ${problem}`,
  );
}

const WORDS = ["title", "description"];
const META: Readonly<Record<Place, readonly string[]>> = {
  form: WORDS,
  setting: [...WORDS, "scope", "workspaceDefault", "repoOverride"],
  secret: [...WORDS, "credentialKind", "input", "per", "address"],
  field: WORDS,
  choice: WORDS,
  part: WORDS,
  row: WORDS,
  value: [...WORDS, "shows"],
};
/* Invariant: What a page may show a value as, with the only type that fits. A choice, a switch, a number and a text need no word for it. */
const SHOWS: Readonly<Record<string, string>> = {
  time: "number",
  link: "string",
  work: "string",
  repository: "string",
};
const UNTITLED: readonly Place[] = ["form", "part", "row", "value"];
const CHILD: Partial<Record<Place, Place>> = { form: "setting", row: "value" };
const SCOPES = ["installation", "workspace", "member", "repository"];
const LIMITS = [
  "min_length",
  "max_length",
  "length_equals",
  "greater_than",
  "less_than",
  "multiple_of",
];
const PATTERNS = ["regex", "includes", "starts_with", "ends_with", "lowercase", "uppercase"];

const definitionOf = ({ _zod }: z.core.$ZodType) => _zod.def as z.core.$ZodTypes["_zod"]["def"];
const isStrict = ({ catchall }: z.core.$ZodObjectDef) =>
  !!catchall && definitionOf(catchall).type === "never";

function checkPattern(at: string, pattern: RegExp) {
  if (pattern.flags !== "" && pattern.flags !== "u")
    refuse(at, `JSON Schema has no flags for a pattern, so /${pattern.flags} would be lost.`);
  try {
    // Why: Paws reads every pattern with this flag, which refuses some that work without it.
    void new RegExp(pattern.source, "u");
  } catch {
    refuse(at, "the pattern must also work with the flag u.");
  }
}

type Rule = Readonly<{ check?: string; format?: string; pattern?: RegExp }>;

function checkRules(at: string, type: z.core.$ZodType) {
  const def = definitionOf(type);
  if ((def as { coerce?: boolean }).coerce) refuse(at, "z.coerce changes the value.");
  const own = def as Rule;
  const rules = [...(own.check ? [own] : []), ...(def.checks ?? []).map(({ _zod }) => _zod.def)];
  for (const { check = "", format = "", pattern } of rules as readonly Rule[]) {
    if (check === "custom")
      refuse(at, "JSON Schema has no match for .refine(). Check it in the plugin's own code.");
    if (check === "overwrite")
      refuse(at, ".trim() and other changes of the value don't reach Paws. Use .regex().");
    if (check === "string_format" && PATTERNS.includes(format)) {
      if (pattern) checkPattern(at, pattern);
    } else if (check === "string_format" || check === "number_format") {
      if (format !== "safeint")
        refuse(at, `Paws doesn't check the format ${format}. Use .regex() or z.int().`);
    } else if (!LIMITS.includes(check)) refuse(at, `Paws doesn't know the rule ${check}.`);
  }
}

/* Why: JSON Schema drops what it can't say, so a rule would be lost without a word. Refuses it here, with the name of the setting. */
function checkType(
  outer: z.core.$ZodType,
  at: string,
  place: Place,
  parents: readonly z.core.$ZodType[] = [],
): Meta {
  let type = outer as z.core.$ZodTypes;
  let meta: Meta = {};
  for (;;) {
    if (parents.includes(type)) refuse(at, "a setting can't contain itself.");
    checkRules(at, type);
    const own: Meta = z.globalRegistry.get(type) ?? {};
    if ("id" in own) refuse(at, ".meta({ id }) isn't possible here.");
    meta = { ...own, ...meta };
    const def = definitionOf(type);
    if (def.type === "default" && place === "value")
      refuse(at, "Paws keeps a value as it was written, so it can't have a default.");
    if (def.type !== "optional" && def.type !== "default") break;
    type = def.innerType as z.core.$ZodTypes;
  }
  const def = definitionOf(type);
  const known = [...META[place], ...(def.type === "array" ? ["uniqueItems"] : [])];
  const unknown = Object.keys(meta).find((key) => !known.includes(key));
  if (unknown !== undefined) refuse(at, `Paws doesn't know "${unknown}" in .meta() here.`);
  if (meta.shows !== undefined && SHOWS[String(meta.shows)] !== def.type)
    refuse(at, `it can't be shown as "${String(meta.shows)}".`);
  if (!UNTITLED.includes(place) && !text(meta.title))
    refuse(at, `give ${place === "choice" ? "each choice" : "it"} a title with .meta().`);
  const inside = (child: z.core.$ZodType, name: string, as: Place = "part") =>
    checkType(child, name, as, [...parents, type]);

  switch (def.type) {
    case "string":
    case "number":
    case "boolean":
    case "enum":
      break;
    case "literal":
      if (def.values.some((value) => value === undefined || typeof value === "bigint"))
        refuse(at, "JSON has no such value.");
      break;
    case "union":
      for (const option of def.options)
        inside(option, at, definitionOf(option).type === "literal" ? "choice" : "part");
      break;
    case "array":
      inside(def.element, `${at}[]`);
      break;
    case "record":
      if (def.mode === "loose") refuse(at, "use z.record().");
      inside(def.keyType, at);
      inside(def.valueType, `${at}.*`);
      break;
    case "object":
      if (!isStrict(def)) refuse(at, "use z.strictObject().");
      for (const [key, child] of Object.entries(def.shape))
        inside(child, at === "" ? key : `${at}.${key}`, CHILD[place] ?? "field");
      break;
    case "transform":
    case "pipe":
      return refuse(at, ".transform(), .pipe() and z.stringbool() change the value.");
    case "catch":
      return refuse(at, ".catch() hides a wrong value.");
    case "date":
      return refuse(at, "JSON has no dates. Use a string with .regex().");
    default:
      return refuse(at, `Paws has no field for the Zod type ${def.type}.`);
  }
  return meta;
}

function toSchema(form: z.ZodObject): Schema {
  const schema = z.toJSONSchema(form, {
    target: "draft-2020-12",
    io: "input",
    override({ jsonSchema }) {
      // Why: The settings page draws choices with their own titles from this form.
      if (jsonSchema.anyOf?.every((choice) => "const" in choice)) {
        jsonSchema.oneOf = jsonSchema.anyOf.map(({ type: _type, ...choice }) => choice);
        delete jsonSchema.anyOf;
      }
      // Why: Zod adds these to every whole number. The plugin didn't ask for them.
      if (jsonSchema.minimum === Number.MIN_SAFE_INTEGER) delete jsonSchema.minimum;
      if (jsonSchema.maximum === Number.MAX_SAFE_INTEGER) delete jsonSchema.maximum;
    },
  });
  const { $schema: _dialect, ...plain } = JSON.parse(JSON.stringify(schema));
  return plain;
}

/* Why: What the Closeout policy passes to a check isn't a setting, so a check gives only this schema as its `configSchema`. */
export function optionsSchema(options: z.ZodObject): Schema {
  checkType(options, "", "part");
  return toSchema(options);
}

/* Why: A plugin's rows and its buttons' forms are checked and drawn by Paws, which gets plain JSON and no Zod object. */
export function valueSchema(values: z.ZodObject): Schema {
  checkType(values, "", "row");
  return toSchema(values);
}

function secretSlot([id, type]: [string, z.core.$ZodType]): PluginSecretSlot {
  const { title, description, credentialKind, input, per, address } = checkType(type, id, "secret");
  const def = definitionOf(type);
  // Why: Paws passes no rule for a secret on, so a rule would be lost without a word.
  if (def.type !== "string" || def.checks?.length || "format" in def)
    refuse(id, "a secret is a plain z.string(). Check its form in the plugin's own code.");
  if (!text(credentialKind)) refuse(id, "a secret needs a credentialKind in .meta().");
  if (input !== undefined && !["line", "text", "file"].includes(String(input)))
    refuse(id, `a secret has no input "${String(input)}".`);
  if (per !== undefined && !text(per)) refuse(id, "per names the list whose entries have it.");
  if (address !== undefined && !text(address))
    refuse(id, "address names the setting that says where it goes.");
  return {
    id,
    credentialKind,
    label: String(title),
    ...(text(description) ? { help: description } : {}),
    ...(input === undefined ? {} : { input: input as PluginSecretSlot["input"] }),
    ...(text(per) ? { per } : {}),
    ...(text(address) ? { address } : {}),
  };
}

/* Invariant: Returns plain JSON. No Zod object leaves the plugin, so its Zod and the one of Paws never meet. */
export function pluginSettings(
  input: Readonly<{
    schemaVersion: number;
    scope: PluginSettingsDeclaration["scope"];
    values: z.ZodObject;
    secrets?: z.ZodObject;
  }> &
    Pick<PluginSettingsDeclaration, "actions" | "presets" | "links" | "copy">,
): PluginSettingsDeclaration &
  Required<
    Pick<PluginSettingsDeclaration, "defaults" | "repoOverrideKeys" | "secrets" | "fields">
  > {
  const { schemaVersion, scope, values, secrets, ...parts } = input;
  checkType(values, "", "form");
  const { properties, ...schema } = toSchema(values);
  const defaults: Record<string, JsonValue> = {};
  const repoOverrideKeys: string[] = [];
  const fields: PluginSettingsField[] = [];
  const settings = Object.entries(properties as Readonly<Record<string, Schema>>).map(
    ([id, { default: preset, scope: own, workspaceDefault, repoOverride, ...setting }]) => {
      if (preset !== undefined) defaults[id] = preset;
      if (repoOverride === true) repoOverrideKeys.push(id);
      if (own !== undefined && !SCOPES.includes(String(own)))
        refuse(id, `there is no scope "${String(own)}".`);
      fields.push({
        id,
        label: String(setting.title),
        ...(text(setting.description) ? { help: setting.description } : {}),
        // Invariant: Paws itself decides which scopes it takes, when it loads the plugin.
        ...(own === undefined ? {} : { scope: own as PluginSettingsField["scope"] }),
        ...(workspaceDefault === true ? { workspaceDefault } : {}),
      });
      return [id, setting] as const;
    },
  );
  if (secrets) checkRules("secrets", secrets);
  if (secrets && !isStrict(secrets.def)) refuse("secrets", "use z.strictObject().");
  return {
    ...parts,
    schemaVersion,
    scope,
    schema: { ...schema, properties: Object.fromEntries(settings) },
    defaults,
    repoOverrideKeys,
    secrets: Object.entries(secrets?.shape ?? {}).map(secretSlot),
    fields,
  };
}
