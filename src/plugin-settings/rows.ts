import {
  lockSettingSectionsSteps,
  readSettingsByPrefixSteps,
  readSettingSteps,
  updateSettingSteps,
  type Q,
  type Steps,
} from "../db";
import {
  PluginConfigError,
  settingNames,
  settingScope,
  vmSettingsOf,
  vmSettingValues,
  type JsonValue,
  type PluginDefinition,
  type PluginId,
} from "../plugins";

export type PluginValues = Readonly<Record<string, JsonValue>>;

/* Invariant: One row for each plugin and workspace. Without a workspace the values are for the whole installation. */
export type StoredPluginSettings = Readonly<{
  pluginId: PluginId;
  workspaceId: string | null;
  revision: number;
  schemaVersion: number;
  values: PluginValues;
}>;

const PREFIX = "plugin-settings.v1:";

export function pluginIdOf({ kind, name }: Pick<PluginDefinition, "kind" | "name">): PluginId {
  return `${kind}:${name}`;
}

export function pluginSettingsKey(pluginId: string, workspaceId: string | null) {
  return PREFIX + (workspaceId === null ? "installation:" : `workspace:${workspaceId}:`) + pluginId;
}

/* Why: The plugin and workspace that a setting's key names, or null for a key of another kind. */
export function pluginSettingsOwner(key: string) {
  const [, workspaceId = null, pluginId] =
    /^plugin-settings\.v1:(?:installation|workspace:([^:]+)):([^:]+:[^:]+)$/.exec(key) ?? [];
  return pluginId === undefined ? null : { workspaceId, pluginId };
}

export function rowText({ revision, schemaVersion, values }: StoredPluginSettings) {
  return JSON.stringify({ revision, schemaVersion, values });
}

/* Why: A plugin that reads its settings only at start keeps the ones Paws started with. */
export type StartupPluginSettings = ReadonlyMap<string, string>;

export const startupPluginSettingsSteps = (q: Q) => readSettingsByPrefixSteps(q, PREFIX);

export function* pluginSettingsRowSteps(
  q: Q,
  pluginId: PluginId,
  workspaceId: string | null,
  startup?: StartupPluginSettings,
): Steps<StoredPluginSettings> {
  const key = pluginSettingsKey(pluginId, workspaceId);
  const text = startup ? (startup.get(key) ?? null) : yield* readSettingSteps(q, key);
  return {
    pluginId,
    workspaceId,
    ...(text === null ? { revision: 0, schemaVersion: 0, values: {} } : JSON.parse(text)),
  };
}

type Target = {
  definition: PluginDefinition;
  // Invariant: Null reads only what holds for the whole installation.
  workspaceId: string | null;
};
type Rows = { installation: StoredPluginSettings; workspace: StoredPluginSettings | null };

function* rowsSteps(q: Q, { definition, workspaceId }: Target, startup?: StartupPluginSettings) {
  const id = pluginIdOf(definition);
  return {
    installation: yield* pluginSettingsRowSteps(q, id, null, startup),
    workspace:
      workspaceId === null ? null : yield* pluginSettingsRowSteps(q, id, workspaceId, startup),
  } satisfies Rows;
}

function declaredScope(definition: PluginDefinition, key: string) {
  const { settings } = definition;
  return settings && settingNames(settings).includes(key) ? settingScope(settings, key) : null;
}

/* Invariant: A value counts only in the scope the plugin declares for it. One it no longer declares stays visible where it was saved, so the plugin's check can report it. */
function visible(definition: PluginDefinition, { installation, workspace }: Rows): PluginValues {
  const from = (row: StoredPluginSettings | null, scope: "installation" | "workspace") =>
    Object.entries(row?.values ?? {}).filter(
      ([key]) => (declaredScope(definition, key) ?? scope) === scope,
    );
  return Object.fromEntries([
    ...from(installation, "installation"),
    ...from(workspace, "workspace"),
  ]);
}

// Why: An admin sees both rows as one form, so a change to either makes an open form stale.
const revisionOf = ({ installation, workspace }: Rows) =>
  installation.revision + (workspace?.revision ?? 0);

export function* readPluginSettingsSteps(q: Q, target: Target, startup?: StartupPluginSettings) {
  const rows = yield* rowsSteps(q, target, startup);
  return { revision: revisionOf(rows), values: visible(target.definition, rows) };
}

/* Why: The settings a VM plugin gets with each VM. A plugin that reads them only at start gets the ones from then, and a form shows the saved ones. */
export function* vmPluginValuesSteps(
  q: Q,
  target: Target,
  startup?: StartupPluginSettings | "saved",
) {
  const { definition } = target;
  const settings = vmSettingsOf(definition);
  if (!settings) return vmSettingValues(definition, {});
  const from = settings.restartRequired && startup !== "saved" ? (startup ?? new Map()) : undefined;
  return vmSettingValues(definition, (yield* readPluginSettingsSteps(q, target, from)).values);
}

export function* savePluginSettingsSteps(
  q: Q,
  input: Target & {
    now: number;
    // Invariant: Refuses the save when someone else saved this form in between.
    expectedRevision?: number;
    next: (current: PluginValues) => PluginValues;
  },
) {
  const { definition, workspaceId, now, expectedRevision } = input;
  yield* lockSettingSectionsSteps(q);
  const rows = yield* rowsSteps(q, input);
  if (expectedRevision !== undefined && expectedRevision !== revisionOf(rows))
    throw new PluginConfigError("Plugin settings revision conflict");
  const current = visible(definition, rows);
  const next = input.next(current);
  const schemaVersion = definition.settings?.schemaVersion ?? 1;
  const scopeOf = (key: string) =>
    declaredScope(definition, key) ??
    (Object.hasOwn(rows.installation.values, key) ? "installation" : "workspace");
  if (!workspaceId && Object.keys(next).some((key) => scopeOf(key) === "workspace"))
    throw new PluginConfigError("Plugin settings require a workspace");
  for (const [scope, row] of Object.entries(rows)) {
    if (!row) continue;
    const values = Object.fromEntries([
      ...Object.entries(row.values).filter(
        ([key]) => !Object.hasOwn(current, key) || scopeOf(key) !== scope,
      ),
      ...Object.entries(next).filter(([key]) => scopeOf(key) === scope),
    ]);
    if (JSON.stringify(values) === JSON.stringify(row.values)) continue;
    const saved = rowText({ ...row, revision: row.revision + 1, schemaVersion, values });
    yield* updateSettingSteps(
      q,
      pluginSettingsKey(row.pluginId, row.workspaceId),
      () => saved,
      now,
    );
  }
  return yield* readPluginSettingsSteps(q, input);
}
