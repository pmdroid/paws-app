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

/* Why: Sizes were saved for each provider until every issue VM got its size from the repository. */
const LEGACY_SIZE_KEYS = {
  "exe-dev": ["cpu", "memory_gb", "disk_gb", "image", "pool"],
  boat: ["cpu", "memory_gb"],
};

export function isLegacyVmSizeSection(section: string): boolean {
  return /^vm_sizes\.(exe-dev|boat)$/.test(section);
}

export function withoutLegacyMemberVm(sections: SettingSections): SettingSections {
  const { member_vm: legacy, ...rest } = sections;
  if (legacy === undefined) return sections;
  if (rest["vm_sizes"] !== undefined) return rest;
  const old = legacy as Record<string, unknown>;
  const provider = old["provider"] === "boat" ? "boat" : "exe-dev";
  const keys = LEGACY_SIZE_KEYS[provider].filter((key) => old[key] !== undefined);
  const vmSizes = {
    ...(old["provider"] === provider ? { provider } : {}),
    ...(old["off_providers"] === undefined ? {} : { off_providers: old["off_providers"] }),
    ...(keys.length ? { [provider]: Object.fromEntries(keys.map((key) => [key, old[key]])) } : {}),
  };
  return Object.keys(vmSizes).length ? { ...rest, vm_sizes: vmSizes } : rest;
}
