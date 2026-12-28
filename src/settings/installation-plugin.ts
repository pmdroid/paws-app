import { openSecret } from "../credentials";
import { readSecretSteps, type Db } from "../db";
import { pluginIdOf, readPluginSettingsSteps } from "../plugin-settings";
import { vmSettingValues, type JsonValue, type PluginDefinition } from "../plugins";
import { bindingName } from "./plugin-administration";

/* Invariant: What a plugin whose settings count for the whole installation gets: the saved values with its defaults, and its saved secrets. */
export function readInstallationPlugin(
  store: Db,
  secretsDir: string,
  definition: PluginDefinition,
): Promise<{
  values: Readonly<Record<string, JsonValue>>;
  secrets: ReadonlyMap<string, string>;
}> {
  const id = pluginIdOf(definition);
  return store.run(function* (q) {
    const saved = yield* readPluginSettingsSteps(q, { definition, workspaceId: null });
    const secrets = new Map<string, string>();
    for (const { id: slot, credentialKind } of definition.settings?.secrets ?? []) {
      const name = bindingName(null, id, slot, credentialKind);
      const row = yield* readSecretSteps(q, name);
      if (row?.value) secrets.set(slot, openSecret(secretsDir, name, row.value));
    }
    return { values: vmSettingValues(definition, saved.values).values, secrets };
  });
}
