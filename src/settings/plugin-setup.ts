import { readSecretSteps, type Q, type Steps } from "../db";
import { pluginIdOf, readPluginSettingsSteps } from "../plugin-settings";
import { createPluginRegistry, runSettingsOf, type PluginInstallation } from "../plugins";
import { bindingName } from "./plugin-administration";

type PluginSetUp = Readonly<{
  /* Invariant: Null when what is saved, together with the defaults, isn't what the plugin asks for. */
  values: Record<string, unknown> | null;
  saved: boolean;
  /* Why: A secret per entry belongs to that entry, so it says nothing about the plugin as a whole. */
  secrets: Readonly<{ declared: number; saved: number }>;
}>;

/* Invariant: What an admin saved for a plugin, never whether it works. */
export function* pluginSetUpSteps(
  q: Q,
  workspaceId: string,
  { definition }: Pick<PluginInstallation, "definition">,
): Steps<PluginSetUp> {
  const id = pluginIdOf(definition);
  const settings = runSettingsOf(definition);
  const row = yield* readPluginSettingsSteps(q, { definition, workspaceId });
  const values = { ...settings?.defaults, ...row.values };
  const slots = (settings?.secrets ?? []).filter(({ per }) => !per);
  let saved = 0;
  for (const { id: slot, credentialKind } of slots)
    if ((yield* readSecretSteps(q, bindingName(workspaceId, id, slot, credentialKind)))?.value)
      saved += 1;
  return {
    values: createPluginRegistry([{ definition }]).validateConfig(id, values) ? values : null,
    saved: row.revision > 0,
    secrets: { declared: slots.length, saved },
  };
}
