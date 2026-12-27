import type {
  JsonValue,
  PluginDefinition,
  PluginSecretSlot,
  PluginSettingsDeclaration,
  PluginSettingsSpec,
} from "./api";
import type { VmProviderPlugin } from "./vm-api";

type Schema = Readonly<Record<string, JsonValue>>;

/* Invariant: The slot that holds a VM provider's own key. Paws keeps that key with its other VM keys and passes it to the plugin. */
export const VM_KEY_SLOT = "token";

function fieldSchema(field: PluginSettingsSpec["fields"][number]): Schema {
  if (field.type === "boolean") return { type: "boolean" };
  return {
    type: "string",
    ...(field.pattern === undefined ? {} : { pattern: field.pattern }),
    ...(field.choices
      ? { oneOf: field.choices.map(({ value, label }) => ({ const: value, title: label })) }
      : {}),
  };
}

/* Why: Plugins built before `settings` declared the same things in `configuration`, `configSchema`, `vm.settings` and `vm.secret`. They keep working until the next plugin API version. */
function oldConfiguration(definition: PluginDefinition): PluginSettingsDeclaration | null {
  const { configuration, configSchema } = definition;
  if (!configuration) return null;
  const { schemaVersion, defaults, repoOverrideKeys, secretSlots } = configuration;
  const schema =
    typeof configSchema === "object" ? configSchema : configSchema === false ? { not: {} } : {};
  return {
    schemaVersion,
    scope: "workspace",
    schema: { ...schema, type: "object" },
    ...(defaults ? { defaults } : {}),
    repoOverrideKeys,
    secrets: (secretSlots ?? []).map((slot) => ({ ...slot, label: slot.id })),
  };
}

const NO_FORM: PluginSettingsSpec = { scope: "workspace", restartRequired: false, fields: [] };

/* Invariant: A password never becomes a setting, because settings are shown and stored as text. */
function formSettings(
  { scope, restartRequired, fields: all }: PluginSettingsSpec,
  secrets: readonly PluginSecretSlot[],
): PluginSettingsDeclaration {
  const fields = all.filter(({ type }) => type !== "password");
  return {
    schemaVersion: 1,
    scope,
    ...(restartRequired ? { restartRequired: true } : {}),
    schema: {
      type: "object",
      additionalProperties: false,
      properties: Object.fromEntries(fields.map((field) => [field.id, fieldSchema(field)])),
      required: fields.filter((field) => field.required).map(({ id }) => id),
    },
    secrets,
    fields: fields.map(({ id, label, help }) => ({
      id,
      label,
      ...(help === undefined ? {} : { help }),
      scope,
    })),
  };
}

const keySlot = (id: string, { label, help }: Readonly<{ label: string; help?: string }>) => ({
  id,
  credentialKind: "api-token",
  label,
  ...(help === undefined ? {} : { help }),
});

export function oldVmSettings({ vm }: PluginDefinition): PluginSettingsDeclaration | null {
  const form = vm?.settings;
  const key = vm?.secret;
  if (!form && !key) return null;
  return formSettings(form ?? NO_FORM, key ? [keySlot(VM_KEY_SLOT, key)] : []);
}

/* Why: A plugin that keeps its own settings described its form beside its definition before `settings`. An installed copy like that must stay able to delete its servers. */
export function setupSettingsOf({
  definition,
  setup,
}: Pick<VmProviderPlugin, "definition" | "setup">): PluginSettingsDeclaration {
  const form = setup?.description;
  if (definition.settings || !form) return definition.settings ?? formSettings(NO_FORM, []);
  return formSettings(
    form,
    form.fields.filter(({ type }) => type === "password").map((field) => keySlot(field.id, field)),
  );
}

function properties(schema: Schema) {
  return (schema.properties ?? {}) as Schema;
}
function requiredKeys(schema: Schema) {
  return (schema.required ?? []) as readonly string[];
}

/* Invariant: A VM plugin could declare both. They become one declaration in which every setting keeps its own scope. */
function oldSettings(definition: PluginDefinition): PluginSettingsDeclaration | null {
  const general = oldConfiguration(definition);
  const vm = oldVmSettings(definition);
  if (!general || !vm) return general ?? vm;
  return {
    ...general,
    ...(vm.restartRequired ? { restartRequired: true } : {}),
    schema: {
      ...general.schema,
      properties: { ...properties(general.schema), ...properties(vm.schema) },
      required: [...new Set([...requiredKeys(general.schema), ...requiredKeys(vm.schema)])],
    },
    secrets: [...(vm.secrets ?? []), ...(general.secrets ?? [])],
    fields: vm.fields ?? [],
  };
}

/* Invariant: Code outside this folder reads a plugin's settings through here, so both ways to declare them behave the same. */
export function pluginSettingsOf(definition: PluginDefinition): PluginSettingsDeclaration | null {
  return definition.settings ?? oldSettings(definition);
}

export function usesOldSettings(definition: PluginDefinition): boolean {
  const { kind, settings, configuration, vm } = definition;
  if (settings) return false;
  // Why: Every VM provider has a key, so without a declaration it names the key the old way.
  return kind === "vm-provider" || !!configuration || !!vm?.settings || !!vm?.secret;
}

export function vmKeyOf(definition: PluginDefinition): PluginSecretSlot | null {
  return pluginSettingsOf(definition)?.secrets?.find(({ id }) => id === VM_KEY_SLOT) ?? null;
}

export function settingNames(settings: PluginSettingsDeclaration | null): readonly string[] {
  return settings ? Object.keys(properties(settings.schema)) : [];
}

/* Why: A setting without a field of its own has the scope of the whole declaration. */
export function settingScope(settings: PluginSettingsDeclaration, key: string) {
  return settings.fields?.find(({ id }) => id === key)?.scope ?? settings.scope;
}

/* Why: The key slot, also for an older plugin that names its key only beside its definition. */
export function vmPluginKey(plugin: {
  definition: PluginDefinition;
  secret?: Readonly<{ label: string }>;
}): Pick<PluginSecretSlot, "label" | "help"> | null {
  const { settings, vm } = plugin.definition;
  return settings ? vmKeyOf(plugin.definition) : (vm?.secret ?? plugin.secret ?? null);
}

/* Why: Every run freezes these settings. A VM provider reads its own when Paws makes a VM, so freezing them too would only stop running work when the provider is updated. */
export function runSettingsOf(definition: PluginDefinition): PluginSettingsDeclaration | null {
  const { kind, settings } = definition;
  if (!settings) return oldConfiguration(definition);
  if (kind !== "vm-provider") return settings;
  if (!settings.repoOverrideKeys?.length) return null;
  return { ...settings, secrets: settings.secrets?.filter(({ id }) => id !== VM_KEY_SLOT) };
}
