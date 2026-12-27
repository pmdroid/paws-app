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

/* Why: Before each plugin had its own settings, a workspace's snapshots stood beside its VM budget. */
export async function saveOldSnapshots(
  db: Db,
  workspaceId: string,
  snapshots: Record<string, string>,
) {
  await db.run((q) =>
    q.exec(
      q.orm
        .insert(q.t.issueVmSpend)
        .values({
          workspaceId,
          snapshots,
          monthlyLimitUsd: 50,
          updatedBy: "owner",
          updatedAt: 1,
        })
        .onConflictDoUpdate({ target: q.t.issueVmSpend.workspaceId, set: { snapshots } }),
    ),
  );
}
