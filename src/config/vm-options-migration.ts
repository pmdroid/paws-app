import type { StoredIssueVmSettings } from "./issue-vm";
import type { SettingSections } from "./settings-store";

type Table = Record<string, unknown>;
export const table = (value: unknown): Table =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Table) : {};

export const MOVED_VM_OPTIONS = [
  {
    key: "exe_dev_image",
    id: "exe-dev",
    name: "exeDevImage",
    field: "exeDevImage",
    fallback: false,
  },
  {
    key: "exe_dev_standalone",
    id: "exe-dev",
    name: "exeDevStandalone",
    field: "exeDevStandalone",
    fallback: false,
  },
  {
    key: "boat_prepare_snapshot",
    id: "boat",
    name: "prepareSnapshot",
    field: "boatPrepareSnapshot",
    fallback: true,
  },
] as const;

export function migrateVmOptions(sections: SettingSections): SettingSections {
  const options = table(sections.vm_options);
  if (options.legacyMoved === true) return sections;
  const previous = Object.fromEntries(
    Object.entries(table(sections.issue_vm)).map(([key, value]) => [key.toLowerCase(), value]),
  );
  const installation = { ...table(options.installation) };
  let moved = false;
  for (const { key, id, name } of MOVED_VM_OPTIONS) {
    const value = previous[key];
    if (typeof value !== "boolean") continue;
    installation[id] = { [name]: value, ...table(installation[id]) };
    moved = true;
  }
  return moved
    ? { ...sections, vm_options: { ...options, installation, legacyMoved: true } }
    : sections;
}

export function movedVmValues(sections: SettingSections) {
  const installation = table(table(sections.vm_options).installation);
  const values: StoredIssueVmSettings = {};
  for (const { id, name, field } of MOVED_VM_OPTIONS) {
    const value = table(installation[id])[name];
    if (typeof value === "boolean") values[field] = value;
  }
  return values;
}

export function vmOptionDefaults(stored: StoredIssueVmSettings | undefined) {
  return Object.fromEntries(
    MOVED_VM_OPTIONS.map(({ field, fallback }) => [field, stored?.[field] ?? fallback]),
  ) as Record<(typeof MOVED_VM_OPTIONS)[number]["field"], boolean>;
}
