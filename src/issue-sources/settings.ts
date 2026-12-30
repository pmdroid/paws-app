import { readSecretSteps, replaceSecretSteps, type Q, type Steps } from "../db";
import { pluginIdOf, readPluginSettingsSteps, type PluginValues } from "../plugin-settings";
import { vmSettingValues, type JsonValue, type PluginDefinition } from "../plugins";
import { bindingName } from "../settings";
import type { IssueSourceSecrets } from "./state";

function secretNames(definition: PluginDefinition, workspaceId: string) {
  return (definition.settings?.secrets ?? []).map(({ id, credentialKind }) => ({
    id,
    name: bindingName(workspaceId, pluginIdOf(definition), id, credentialKind),
  }));
}

export type SourceSettings = {
  values: PluginValues;
  secrets: ReadonlyMap<string, string>;
  // Invariant: False while a required setting is missing.
  complete: boolean;
};

/* Invariant: The one place that reads what an admin saved on a tracker's page. */
export function* sourceSettingsSteps(
  q: Q,
  definition: PluginDefinition,
  workspaceId: string,
  open: IssueSourceSecrets["open"] | undefined,
): Steps<SourceSettings> {
  const saved = yield* readPluginSettingsSteps(q, { definition, workspaceId });
  const { values, complete } = vmSettingValues(definition, saved.values);
  const secrets = new Map<string, string>();
  for (const { id, name } of open ? secretNames(definition, workspaceId) : []) {
    const row = yield* readSecretSteps(q, name);
    if (row?.value) secrets.set(id, open!(name, row.value));
  }
  return { values, secrets, complete };
}

/* Security: What the plugin's own code gets as `config`. It holds the secrets, so it never goes into an answer. */
export function configOf({ values, secrets }: SourceSettings): Record<string, JsonValue> {
  return { ...values, ...Object.fromEntries(secrets) };
}

export function* forgetSecretsSteps(q: Q, definition: PluginDefinition, workspaceId: string) {
  for (const { name } of secretNames(definition, workspaceId)) {
    const row = yield* readSecretSteps(q, name);
    if (row?.value) yield* replaceSecretSteps(q, name, null, row.version);
  }
}
