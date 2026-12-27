import type { SettingSections } from "./settings-store";

type Table = Record<string, unknown>;
const table = (value: unknown): Table =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Table) : {};

/* Why: These switches had keys of their own among the issue VM settings before each VM plugin got its own settings. */
export const MOVED_VM_OPTIONS = [
  {
    key: "exe_dev_image",
    id: "exe-dev",
    name: "exeDevImage",
    field: "exeDevImage",
  },
  {
    key: "exe_dev_standalone",
    id: "exe-dev",
    name: "exeDevStandalone",
    field: "exeDevStandalone",
  },
  {
    key: "boat_prepare_snapshot",
    id: "boat",
    name: "prepareSnapshot",
    field: "boatPrepareSnapshot",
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
