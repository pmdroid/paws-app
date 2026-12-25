import { workspaceMemberSteps, workspaceMemberUsable, type Db } from "../db";
import type { VmSettingsDescription } from "../plugins";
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

export function vmConfigurationPatch(description: VmSettingsDescription, value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entries: [string, VmSettingValue][] = [];
  for (const [id, raw] of Object.entries(value)) {
    const field = description.fields.find((candidate) => candidate.id === id);
    if (!field) return null;
    if (field.type === "boolean") {
      if (typeof raw !== "boolean") return null;
      entries.push([id, raw]);
    } else {
      if (typeof raw !== "string" || raw.length > 4096) return null;
      const text = raw.trim();
      if (
        (field.required && !text) ||
        (field.pattern && !new RegExp(field.pattern).test(text)) ||
        (field.choices && !field.choices.some((choice) => choice.value === text))
      )
        return null;
      entries.push([id, text]);
    }
  }
  return entries.length ? Object.fromEntries(entries) : null;
}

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
