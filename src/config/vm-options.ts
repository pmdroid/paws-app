import type { PluginSettingsSpec } from "../plugins";
import { saveSettingsSections } from "./file";
import type { StoredIssueVmSettings } from "./issue-vm";
import { readSettingSections, type SettingSections } from "./settings-store";
import { MOVED_VM_OPTIONS, table } from "./vm-options-migration";

type VmSettingValue = string | boolean;

function workspaceKey(spec: PluginSettingsSpec, workspaceId?: string) {
  if (spec.scope === "installation") return "installation";
  if (!workspaceId) throw new Error("A workspace is required for these VM options.");
  return `workspace:${workspaceId}`;
}

export function readVmPluginOptions(
  source: string | SettingSections,
  id: string,
  spec: PluginSettingsSpec,
  workspaceId?: string,
): Record<string, VmSettingValue> {
  const options = table(
    (typeof source === "string" ? readSettingSections(source) : source).vm_options,
  );
  const scope = workspaceKey(spec, workspaceId);
  const values: [string, VmSettingValue][] = [];
  for (const { id: name, type } of spec.fields) {
    if (type === "password") continue;
    const moved = MOVED_VM_OPTIONS.find((entry) => entry.id === id && entry.name === name);
    const provider = table(table(options[moved ? "installation" : scope])[id]);
    const value = provider[name] ?? moved?.fallback;
    const patch = vmConfigurationPatch(spec, { [name]: value });
    if (patch) values.push(...Object.entries(patch));
  }
  return Object.fromEntries(values);
}

function withOptions(
  stored: SettingSections,
  id: string,
  scope: string,
  values: Record<string, VmSettingValue>,
) {
  const options = { ...table(stored.vm_options) };
  const previous = { ...table(stored.issue_vm) };
  for (const [name, value] of Object.entries(values)) {
    const moved = MOVED_VM_OPTIONS.find((entry) => entry.id === id && entry.name === name);
    const section = moved ? "installation" : scope;
    const group = table(options[section]);
    options[section] = { ...group, [id]: { ...table(group[id]), [name]: value } };
    // Why: Keep old Paws able to read the last saved switches for one release.
    if (moved) {
      previous[moved.key] = value;
      options.legacyMoved = true;
    }
  }
  return { vm_options: options, ...(Object.keys(previous).length ? { issue_vm: previous } : {}) };
}

export async function saveVmPluginOptions(
  home: string,
  id: string,
  spec: PluginSettingsSpec,
  values: Record<string, VmSettingValue>,
  workspaceId?: string,
) {
  const scope = workspaceKey(spec, workspaceId);
  const patch = vmConfigurationPatch(spec, values);
  if (
    !patch ||
    spec.fields.some(({ id: name, type }) => type === "password" && Object.hasOwn(patch, name))
  )
    throw new Error("Invalid VM plugin options.");
  return saveSettingsSections(home, (stored) => withOptions(stored, id, scope, patch));
}

export function patchIssueVmPluginOptions(home: string, patch: StoredIssueVmSettings) {
  return saveSettingsSections(home, (stored) => {
    let next = stored;
    for (const { id, name, field } of MOVED_VM_OPTIONS) {
      const value = patch[field];
      if (typeof value === "boolean")
        next = { ...next, ...withOptions(next, id, "installation", { [name]: value }) };
    }
    return next;
  });
}

export function vmConfigurationPatch(description: PluginSettingsSpec, value: unknown) {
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
