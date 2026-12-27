import { vmProviderTokenPath } from "../config";
import { workspaceMemberSteps, workspaceMemberUsable, type Db } from "../db";
import { secretFileExists } from "../credentials";
import { savePluginSettingsSteps, vmPluginValuesSteps } from "../plugin-settings";
import {
  vmSettingsOf,
  vmSettingValues,
  type JsonValue,
  type PluginDefinition,
  type SetupVmPlugin,
  type VmSettingsDescription,
} from "../plugins";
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

export function vmConfigurationPatch({ fields }: VmSettingsDescription, value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entries: [string, VmSettingValue][] = [];
  for (const [id, raw] of Object.entries(value)) {
    const field = fields.find((candidate) => candidate.id === id);
    if (!field) return null;
    if (field.type === "boolean") {
      if (typeof raw !== "boolean") return null;
      entries.push([id, raw]);
    } else {
      if (typeof raw !== "string" || raw.length > 4096) return null;
      const text = raw.trim();
      if (
        (field.required && !text) ||
        (text && field.pattern && !new RegExp(field.pattern).test(text)) ||
        (text && field.choices && !field.choices.some((choice) => choice.value === text))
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

type Schema = Readonly<Record<string, JsonValue>>;

/* Why: The Runner VMs form knows only switches and text, so it leaves out a setting of any other type. */
function describe(definition: PluginDefinition): VmSettingsDescription | null {
  if (definition.vm?.settings && !definition.settings) return definition.vm.settings;
  const settings = vmSettingsOf(definition);
  if (!settings) return null;
  const { schema, scope, restartRequired = false, fields = [] } = settings;
  const properties = schema.properties as Readonly<Record<string, Schema>>;
  const names = new Set([...fields.map(({ id }) => id), ...Object.keys(properties)]);
  return {
    scope,
    restartRequired,
    fields: [...names].flatMap((id) => {
      const { type, title, description, pattern, oneOf } = properties[id]!;
      if (type !== "boolean" && type !== "string") return [];
      const field = fields.find((candidate) => candidate.id === id);
      const help = field?.help ?? description;
      const choices = (oneOf as readonly { const: string; title?: string }[] | undefined)?.map(
        (choice) => ({ value: choice.const, label: choice.title ?? choice.const }),
      );
      return {
        id,
        type: type === "boolean" ? "boolean" : "text",
        label: field?.label ?? String(title ?? id),
        ...(typeof help === "string" ? { help } : {}),
        ...(typeof pattern === "string" ? { pattern } : {}),
        ...(choices ? { choices } : {}),
        ...((schema.required as readonly string[] | undefined)?.includes(id)
          ? { required: true }
          : {}),
      };
    }),
  };
}

export function vmProviderSettings(
  store: Db,
  definition: PluginDefinition,
): VmPluginSettings | undefined {
  const canEdit = verifyVmWorkspaceAdmin(store);
  const description = describe(definition);
  if (!description) return undefined;
  return {
    description,
    canEdit,
    async values({ workspaceId }) {
      const { values } = await store.run((q) =>
        vmPluginValuesSteps(q, { definition, workspaceId }, "saved"),
      );
      return values as Record<string, VmSettingValue>;
    },
    async save(actor, patch) {
      if (!(await canEdit(actor))) throw new Error("VM settings require a workspace admin.");
      if (
        description.fields.some(({ id, type }) => type === "password" && Object.hasOwn(patch, id))
      )
        throw new Error("Invalid VM plugin options.");
      await store.transaction((q) =>
        savePluginSettingsSteps(q, {
          definition,
          workspaceId: actor.workspaceId,
          now: Date.now(),
          next(current) {
            const next: Record<string, JsonValue> = { ...current, ...patch };
            for (const key of Object.keys(next)) if (next[key] === "") delete next[key];
            const { values } = vmSettingValues(definition, next);
            if (Object.keys(patch).some((key) => patch[key] !== "" && values[key] !== patch[key]))
              throw new VmConfigurationRefused("Check the provider's settings and try again.");
            return next;
          },
        }),
      );
    },
  };
}
