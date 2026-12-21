import { workspaceMemberSteps, workspaceMemberUsable, type Db } from "../db";
import type { EnvSource } from "../config";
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

export function verifyVmInstallationOperator(source: EnvSource, store: Db) {
  /* Invariant: Both values must be granted by the deployment operator. In particular the
   * workspace role, local dashboard mode, and a matching email are not grants.
   */
  const workspace = source.PAWS_VM_OPERATOR_WORKSPACE_ID;
  const linearUser = source.PAWS_VM_OPERATOR_LINEAR_USER_ID;
  return async (actor: VmConfigurationActor) => {
    if (!workspace || !linearUser || actor.workspaceId !== workspace) return false;
    const member = await store.run((q) => workspaceMemberSteps(q, workspace, actor.userId));
    return (
      member !== null &&
      workspaceMemberUsable(member) &&
      member.role === "admin" &&
      member.linearUserId === linearUser
    );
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
