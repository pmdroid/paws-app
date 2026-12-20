import type { SettingSections } from "./settings-store";

export const MEMBER_VM_PROVIDERS = ["exe-dev", "boat"] as const;
export type MemberVmProviderName = (typeof MEMBER_VM_PROVIDERS)[number];

export type MemberVmSize = {
  cpu?: number;
  memoryGb?: number;
  diskGb?: number;
  image?: string;
  /** The exe.dev pool Create VM places runner VMs in, unless the member picks another. */
  pool?: string;
};

export type VmSizes = {
  provider?: MemberVmProviderName;
  offProviders?: MemberVmProviderName[];
};

const LEGACY_SIZE_KEYS = {
  "exe-dev": ["cpu", "memory_gb", "disk_gb", "image", "pool"],
  boat: ["cpu", "memory_gb"],
};

export function assignMemberVmKey(settings: VmSizes, key: string, value: unknown): void {
  if (key === "provider") {
    if (!(MEMBER_VM_PROVIDERS as readonly unknown[]).includes(value))
      throw new Error("Saved settings vm_sizes.provider must be exe-dev or boat");
    settings.provider = value as MemberVmProviderName;
    return;
  }
  if (key === "off_providers") {
    if (
      !Array.isArray(value) ||
      !value.every((id) => (MEMBER_VM_PROVIDERS as readonly unknown[]).includes(id))
    )
      throw new Error(
        'Saved settings vm_sizes.off_providers must be a list of "exe-dev" or "boat"',
      );
    settings.offProviders = [...new Set(value as MemberVmProviderName[])];
    return;
  }
  throw new Error(
    `Saved settings have an unknown key: vm_sizes.${key} (use provider, off_providers)`,
  );
}

export function parseMemberVmSettings(value: unknown): VmSizes {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("vm_sizes must be an object");
  const { offProviders } = value as Record<string, unknown>;
  const settings: VmSizes = {};
  if (offProviders != null) assignMemberVmKey(settings, "off_providers", offProviders);
  return settings;
}

export function memberVmSection(
  settings: VmSizes | undefined,
): Record<string, unknown> | undefined {
  const section: Record<string, unknown> = {
    ...(settings?.provider === undefined ? {} : { provider: settings.provider }),
    ...(settings?.offProviders?.length ? { off_providers: settings.offProviders } : {}),
  };
  return Object.keys(section).length ? section : undefined;
}

export function memberVmProvider(settings: VmSizes | undefined): MemberVmProviderName {
  return settings?.provider ?? "exe-dev";
}

const BOAT_SIZES = [
  [2, 4],
  [4, 8],
  [8, 16],
  [16, 32],
] as const;

export function checkMemberVmSize(provider: MemberVmProviderName, size: MemberVmSize): void {
  if (provider === "boat") checkVmSizeIn("boat", size, BOAT_SIZES);
}

function checkVmSizeIn(
  name: string,
  size: MemberVmSize,
  pairs: readonly (readonly [number, number])[],
): void {
  if (size.cpu === undefined && size.memoryGb === undefined) return;
  if (pairs.some(([cpu, memory]) => cpu === size.cpu && memory === size.memoryGb)) return;
  const sizes = pairs.map(([cpu, memory]) => `${cpu}/${memory}`);
  const allowed =
    sizes.length < 2
      ? (sizes[0] ?? "no size")
      : `${sizes.slice(0, -1).join(", ")} or ${sizes.at(-1)}`;
  const asked =
    size.cpu === undefined
      ? `${size.memoryGb} GB size without cpu`
      : size.memoryGb === undefined
        ? `${size.cpu} vCPU size without memory_gb`
        : `${size.cpu} vCPU / ${size.memoryGb} GB size`;
  throw new Error(`${name} has no ${asked}. Use ${allowed}.`);
}

const RETIRED_MEMBER_VM_PROVIDERS: readonly unknown[] = ["instabox"];

export function upgradeSettingSections(sections: SettingSections): SettingSections {
  return withoutRetiredProvidersOff(withoutLegacyMemberVm(sections));
}

function withoutRetiredProvidersOff(sections: SettingSections): SettingSections {
  const vmSizes = sections["vm_sizes"] as Record<string, unknown> | undefined;
  const off = vmSizes?.["off_providers"];
  if (!Array.isArray(off) || !off.some((id) => RETIRED_MEMBER_VM_PROVIDERS.includes(id)))
    return sections;
  return {
    ...sections,
    vm_sizes: {
      ...vmSizes,
      off_providers: off.filter((id) => !RETIRED_MEMBER_VM_PROVIDERS.includes(id)),
    },
  };
}

function withoutLegacyMemberVm(sections: SettingSections): SettingSections {
  const { member_vm: legacy, ...rest } = sections;
  if (legacy === undefined) return sections;
  if (rest["vm_sizes"] !== undefined) return rest;
  const old = legacy as Record<string, unknown>;
  const provider = MEMBER_VM_PROVIDERS.includes(old["provider"] as MemberVmProviderName)
    ? (old["provider"] as MemberVmProviderName)
    : "exe-dev";
  const keys = LEGACY_SIZE_KEYS[provider].filter((key) => old[key] !== undefined);
  const vmSizes = {
    ...(old["provider"] === provider ? { provider } : {}),
    ...(old["off_providers"] === undefined ? {} : { off_providers: old["off_providers"] }),
    ...(keys.length ? { [provider]: Object.fromEntries(keys.map((key) => [key, old[key]])) } : {}),
  };
  return Object.keys(vmSizes).length ? { ...rest, vm_sizes: vmSizes } : rest;
}
