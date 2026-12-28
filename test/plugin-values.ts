import type { Db } from "../src/db";
import { savePluginSettingsSteps, type PluginValues } from "../src/plugin-settings";
import type { PluginDefinition, PluginSettingsDeclaration } from "../src/plugins";

export const workspaceSettings = (
  properties: PluginSettingsDeclaration["schema"] = {},
): PluginSettingsDeclaration => ({
  schemaVersion: 1,
  scope: "workspace",
  schema: { type: "object", properties },
});

/* Why: Saves a plugin's settings the way its form does, with everything else it already had. */
export function savePluginValues(
  db: Db,
  definition: PluginDefinition,
  workspaceId: string | null,
  values: PluginValues,
) {
  return db.transaction((q) =>
    savePluginSettingsSteps(q, {
      definition,
      workspaceId,
      now: Date.now(),
      next: (current) => ({ ...current, ...values }),
    }),
  );
}
