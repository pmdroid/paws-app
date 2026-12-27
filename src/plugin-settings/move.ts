import { migrateVmOptions } from "../config";
import {
  claimSettingSteps,
  issueVmSnapshotSettingsSteps,
  lockSettingSectionsSteps,
  readSettingsByPrefixSteps,
  readSettingSectionsSteps,
  type Q,
} from "../db";
import { journal } from "../journal";
import type { JsonValue, PluginId } from "../plugins";
import { pluginSettingsKey, rowText, type PluginValues, type StoredPluginSettings } from "./rows";

const OLD_CONFIGURATION = "plugin-configuration.v1:";

const table = (value: unknown): Record<string, JsonValue> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, JsonValue>)
    : {};

function parsed(key: string, text: string) {
  try {
    return table(JSON.parse(text));
  } catch {
    journal(`Could not read the saved plugin settings in ${key}. They stay where they are.`);
    return {};
  }
}

/* Invariant: Copies the values that plugins had in three older places, and only for a plugin that has no row yet. A later start then never undoes what an admin saved since, and a start that fails leaves the old values as they were. */
export function* movePluginSettingsSteps(q: Q, now = Date.now()) {
  yield* lockSettingSectionsSteps(q);
  const found = new Map<string, StoredPluginSettings>();
  const add = (pluginId: PluginId, workspaceId: string | null, more: PluginValues) => {
    if (!Object.keys(more).length) return;
    const key = pluginSettingsKey(pluginId, workspaceId);
    const values = { ...found.get(key)?.values, ...more };
    found.set(key, { pluginId, workspaceId, revision: 1, schemaVersion: 1, values });
  };
  const sections = yield* readSettingSectionsSteps(q, ["issue_vm", "vm_options"]);
  const { vm_options: options } = migrateVmOptions(sections);
  for (const [scope, plugins] of Object.entries(table(options))) {
    const [, workspaceId] = /^workspace:(.+)$/.exec(scope) ?? [];
    if (scope !== "installation" && !workspaceId) continue;
    for (const [id, values] of Object.entries(table(plugins)))
      add(`vm-provider:${id}`, workspaceId ?? null, table(values));
  }
  for (const [key, text] of yield* readSettingsByPrefixSteps(q, OLD_CONFIGURATION))
    for (const [id, values] of Object.entries(table(parsed(key, text).values)))
      add(id as PluginId, key.slice(OLD_CONFIGURATION.length), table(values));
  for (const { workspaceId, snapshots } of yield* issueVmSnapshotSettingsSteps(q))
    for (const [id, snapshot] of Object.entries(snapshots))
      if (snapshot) add(`vm-provider:${id}`, workspaceId, { snapshot });
  for (const [key, row] of found) yield* claimSettingSteps(q, key, rowText(row), now);
}
