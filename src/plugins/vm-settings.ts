import Ajv2020, { type ValidateFunction } from "ajv/dist/2020";
import type { JsonValue, PluginDefinition, PluginSettingsDeclaration } from "./api";
import { oldVmSettings, settingNames } from "./settings";

type Values = Readonly<Record<string, JsonValue>>;

/* Why: An older plugin's `configuration` belongs to runs. Only what it declared for its VMs reaches them. */
export function vmSettingsOf(definition: PluginDefinition): PluginSettingsDeclaration | null {
  const settings = definition.settings ?? oldVmSettings(definition);
  return settingNames(settings).length ? settings : null;
}

const checks = new WeakMap<PluginDefinition, ValidateFunction>();

function checkOf(
  definition: PluginDefinition,
  { schema }: PluginSettingsDeclaration,
  oldPatterns: boolean,
) {
  const known = checks.get(definition);
  if (known) return known;
  const ajv = new Ajv2020({
    addUsedSchema: false,
    allErrors: true,
    strict: false,
    // Why: Older plugins wrote their patterns for a plain RegExp.
    unicodeRegExp: !oldPatterns,
  });
  const check = ajv.compile(schema);
  checks.set(definition, check);
  return check;
}

/* Invariant: A saved value that no longer fits the plugin's schema counts as not set, so an update of the plugin can't stop a VM with it. `complete` is false while a required setting is missing. */
export function vmSettingValues(
  definition: PluginDefinition,
  saved: Values,
  oldPatterns = definition.settings === undefined,
): { values: Values; complete: boolean } {
  const settings = vmSettingsOf(definition);
  if (!settings) return { values: {}, complete: true };
  const names = settingNames(settings);
  const pick = (values: Values) =>
    Object.fromEntries(
      names
        .filter((name) => Object.hasOwn(values, name) && values[name] !== "")
        .map((name) => [name, values[name]!]),
    );
  const check = checkOf(definition, settings, oldPatterns);
  const usable = pick(saved);
  if (!check(usable))
    for (const { instancePath } of check.errors ?? []) {
      const name = instancePath.split("/")[1]?.replaceAll("~1", "/").replaceAll("~0", "~");
      if (name !== undefined) delete usable[name];
    }
  const values = pick({ ...settings.defaults, ...usable });
  return { values, complete: check(values) };
}
