import { saveVmPluginOptions, readVmPluginOptions, vmProviderTokenPath } from "../config";
import {
  saveIssueVmSpendSettingsSteps,
  issueVmSpendSettingsSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  type Db,
} from "../db";
import { secretFileExists } from "../credentials";
import type { SetupVmPlugin, VmSettingsDescription } from "../plugins";
import type { WorkspacePrincipal } from "../workspace";

export type VmSettingValue = string | boolean;
type VmConfigurationActor = Pick<WorkspacePrincipal, "workspaceId" | "userId">;
export type VmPluginSettings = {
  description: VmSettingsDescription;
  values(actor: VmConfigurationActor): Promise<Record<string, VmSettingValue | null>>;
  canEdit(actor: VmConfigurationActor): Promise<boolean>;
  save(actor: VmConfigurationActor, values: Record<string, VmSettingValue>): Promise<void>;
};

/* Why: A save that checked the values with the provider and refused them says why, so the admin can
 * fix the form instead of retrying blind.
 */
export class VmConfigurationRefused extends Error {
  override name = "VmConfigurationRefused";
}

export function verifyVmWorkspaceAdmin(store: Db) {
  return async ({ workspaceId, userId }: VmConfigurationActor) => {
    const member = await store.run((q) => workspaceMemberSteps(q, workspaceId, userId));
    return member !== null && workspaceMemberUsable(member) && member.role === "admin";
  };
}

/* Security: The plugin checks and keeps the settings, but only a workspace admin reaches its form. */
export function setupVmSettings(
  store: Db,
  home: string,
  { definition, setup }: SetupVmPlugin,
): VmPluginSettings {
  const admin = verifyVmWorkspaceAdmin(store);
  return {
    description: setup.description,
    canEdit: async (actor) =>
      !(setup.firstKeyOnly && secretFileExists(vmProviderTokenPath(home, definition.name))) &&
      (await admin(actor)),
    values: () => setup.values(),
    async save(actor, values) {
      if (!(await admin(actor))) throw new Error("This VM provider setup is not permitted.");
      const refused = await setup.save(values);
      if (refused !== null) throw new VmConfigurationRefused(refused);
    },
  };
}

export { vmConfigurationPatch } from "../config";

export async function vmConfigurationView(
  settings: VmPluginSettings,
  actor?: VmConfigurationActor,
) {
  const { scope, restartRequired, fields } = settings.description;
  const canEdit = actor ? await settings.canEdit(actor) : false;
  const values = canEdit && actor ? await settings.values(actor) : {};
  return {
    scope,
    restartRequired,
    canEdit,
    fields: fields.map(({ pattern: _pattern, ...field }) => field),
    values: Object.fromEntries(
      fields.map(({ id, type }) => [id, type === "password" ? null : (values[id] ?? null)]),
    ),
  };
}

export function vmProviderSettings(
  store: Db,
  home: string,
  id: string,
  description: VmSettingsDescription,
  defaultLimitUsd: number,
): VmPluginSettings {
  const canEdit = verifyVmWorkspaceAdmin(store);
  return {
    description,
    canEdit,
    async values({ workspaceId }) {
      const values = readVmPluginOptions(home, id, description, workspaceId);
      if (id !== "boat") return values;
      const row = await store.run((q) => issueVmSpendSettingsSteps(q, workspaceId));
      return { ...values, snapshot: row?.snapshots.boat ?? null };
    },
    async save(actor, patch) {
      if (!(await canEdit(actor))) throw new Error("VM settings require a workspace admin.");
      const { workspaceId, userId } = actor;
      const values = { ...patch };
      // Why: Boat's snapshot belongs to its workspace spend settings, while preparation belongs to the installation.
      if (id === "boat") delete values.snapshot;
      if (Object.keys(values).length)
        await saveVmPluginOptions(home, id, description, values, workspaceId);
      if (id === "boat" && typeof patch.snapshot === "string") {
        const snapshot = patch.snapshot || null;
        await store.transaction((q) =>
          saveIssueVmSpendSettingsSteps(q, {
            workspaceId,
            changes: { snapshots: { boat: snapshot } },
            defaultLimitUsd,
            updatedBy: userId,
            now: Date.now(),
          }),
        );
      }
    },
  };
}
