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

/* Why: Paws keeps a tracker's connection and account links, so it answers these buttons of a tracker itself. */
export const TRACKER_BUTTONS: readonly string[] = [
  "connect",
  "check",
  "disconnect",
  "link",
  "unlink",
];

/* Why: A plugin built for an older Paws would otherwise start without the settings it declares. Only a check still uses `configSchema`, for what the Closeout policy passes to it. */
export function oldSettingsField(definition: PluginDefinition): string | null {
  const { configuration, vm } = definition as OldFields;
  if (configuration !== undefined) return "configuration";
  if (vm?.settings !== undefined) return "vm.settings";
  if (vm?.secret !== undefined) return "vm.secret";
  const { kind, configSchema } = definition;
  return configSchema !== undefined && kind !== "stage" ? "configSchema" : null;
}

export function vmKeyOf({ settings }: PluginDefinition): PluginSecretSlot | null {
  return settings?.secrets?.find(({ id }) => id === VM_KEY_SLOT) ?? null;
}

export function settingNames(
  settings: PluginSettingsDeclaration | null | undefined,
): readonly string[] {
  return Object.keys((settings?.schema.properties ?? {}) as Readonly<Record<string, JsonValue>>);
}

/* Why: Values are saved for the whole installation or for a workspace. A default that a workspace sets for its people or repositories is a value of the workspace. */
export function settingScope(settings: PluginSettingsDeclaration, key: string) {
  const own = settings.fields?.find(({ id }) => id === key)?.scope ?? settings.scope;
  return own === "installation" ? own : "workspace";
}

export type SettingsEntry = Readonly<Record<string, JsonValue>> & Readonly<{ id: string }>;

/* Why: Paws gives a plugin with a secret per entry one entry at a time. Null for every other plugin. */
export function settingEntries(
  settings: PluginSettingsDeclaration | null | undefined,
  values: Readonly<Record<string, unknown>> = {},
): readonly SettingsEntry[] | null {
  const list = settings?.secrets?.find(({ per }) => per)?.per;
  if (!list) return null;
  const entries = values[list];
  return Array.isArray(entries)
    ? entries.filter((entry): entry is SettingsEntry => typeof entry?.id === "string")
    : [];
}

export const entrySlot = (slot: string, entry: string) => `${slot}-${entry}`;

export type EntrySecretSlot = PluginSecretSlot & Readonly<{ entry?: string }>;

/* Invariant: The secrets that can be saved with these values: a secret per entry is there once for each of them. */
export function secretSlots(
  settings: PluginSettingsDeclaration | null | undefined,
  values?: Readonly<Record<string, unknown>>,
): EntrySecretSlot[] {
  const entries = settingEntries(settings, values) ?? [];
  return (settings?.secrets ?? []).flatMap(({ per, ...slot }) =>
    per
      ? entries.map(({ id }) => ({
          ...slot,
          id: entrySlot(slot.id, id),
          label: `${id} ${slot.label}`,
          entry: id,
        }))
      : [slot],
  );
}

const serverOf = (address: unknown) => {
  const url = URL.parse(String(address ?? ""));
  return url ? url.origin : String(address ?? "");
};

/* Security: The first saved secret that these values would send to another server than the one it was saved for. */
export function movedSecret(
  slots: readonly PluginSecretSlot[],
  saved: (slot: string) => boolean,
  before: Readonly<Record<string, unknown>>,
  next: Readonly<Record<string, unknown>>,
): PluginSecretSlot | undefined {
  return slots.find(({ id, address }) => {
    const server = address && serverOf(before[address]);
    return server && server !== serverOf(next[address!]) && saved(id);
  });
}

export type SettingsPart = "workspace" | "member" | "repository";

/* Invariant: What one form holds: the workspace's own settings with the defaults it sets for others, or what one person or one repository sets. Runs get only the workspace's part. */
export function settingsPart(
  settings: PluginSettingsDeclaration,
  part: SettingsPart,
): PluginSettingsDeclaration {
  const fields = new Map(settings.fields?.map((field) => [field.id, field]));
  const others = (key: string) => {
    const scope = fields.get(key)?.scope;
    return scope === "member" || scope === "repository" ? scope : null;
  };
  const names = settingNames(settings);
  const kept = names.filter((key) => {
    const other = others(key);
    return part === "workspace"
      ? !other || fields.get(key)?.workspaceDefault === true
      : other === part;
  });
  if (part === "workspace" && !names.some(others)) return settings;
  const pick = (values: Readonly<Record<string, JsonValue>> = {}) =>
    Object.fromEntries(Object.entries(values).filter(([key]) => kept.includes(key)));
  // Why: A workspace may leave out the default for its people.
  const needed = (key: string) => kept.includes(key) && !(part === "workspace" && others(key));
  const { properties, required, ...schema } = settings.schema;
  return {
    ...settings,
    schema: {
      ...schema,
      properties: pick(properties as Readonly<Record<string, JsonValue>>),
      ...(required ? { required: (required as readonly string[]).filter(needed) } : {}),
    },
    defaults: pick(settings.defaults),
    repoOverrideKeys: settings.repoOverrideKeys?.filter((key) => kept.includes(key)),
    fields: settings.fields?.filter(({ id }) => kept.includes(id)),
  };
}

/* Why: Every run freezes these settings. A VM provider reads its own when Paws makes a VM, so freezing them too would only stop running work when the provider is updated. */
export function runSettingsOf({
  kind,
  settings,
}: PluginDefinition): PluginSettingsDeclaration | null {
  if (!settings) return null;

  const own = settingsPart(settings, "workspace");
  if (kind !== "vm-provider") return own;
  if (!settings.repoOverrideKeys?.length) return null;
  return { ...own, secrets: settings.secrets?.filter(({ id }) => id !== VM_KEY_SLOT) };
}
