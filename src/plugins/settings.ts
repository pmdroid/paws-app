import type {
  JsonValue,
  PluginDefinition,
  PluginSecretSlot,
  PluginSettingsDeclaration,
} from "./api";

/* Invariant: The slot that holds a VM provider's own key. Paws keeps that key with its other VM keys and passes it to the plugin. */
export const VM_KEY_SLOT = "token";

type OldFields = Readonly<{
  configuration?: unknown;
  vm?: Readonly<{ settings?: unknown; secret?: unknown }>;
}>;

/* Why: A plugin built for an older Paws would otherwise start without the settings it declares. An issue source describes its connection in `configSchema`, and a check what the Closeout policy passes to it. */
export function oldSettingsField(definition: PluginDefinition): string | null {
  const { configuration, vm } = definition as OldFields;
  if (configuration !== undefined) return "configuration";
  if (vm?.settings !== undefined) return "vm.settings";
  if (vm?.secret !== undefined) return "vm.secret";
  const { kind, configSchema } = definition;
  return configSchema !== undefined && kind !== "issue-provider" && kind !== "stage"
    ? "configSchema"
    : null;
}

export function vmKeyOf({ settings }: PluginDefinition): PluginSecretSlot | null {
  return settings?.secrets?.find(({ id }) => id === VM_KEY_SLOT) ?? null;
}

export function settingNames(
  settings: PluginSettingsDeclaration | null | undefined,
): readonly string[] {
  return Object.keys((settings?.schema.properties ?? {}) as Readonly<Record<string, JsonValue>>);
}

/* Why: A setting without a field of its own has the scope of the whole declaration. */
export function settingScope(settings: PluginSettingsDeclaration, key: string) {
  return settings.fields?.find(({ id }) => id === key)?.scope ?? settings.scope;
}

/* Why: Every run freezes these settings. A VM provider reads its own when Paws makes a VM, so freezing them too would only stop running work when the provider is updated. */
export function runSettingsOf({
  kind,
  settings,
}: PluginDefinition): PluginSettingsDeclaration | null {
  if (!settings) return null;
  if (kind === "network") return null;
  if (kind !== "vm-provider") return settings;
  if (!settings.repoOverrideKeys?.length) return null;
  return { ...settings, secrets: settings.secrets?.filter(({ id }) => id !== VM_KEY_SLOT) };
}
