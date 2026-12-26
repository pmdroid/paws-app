import { boatCatalogue } from "../plugins";
import type { SettingSections } from "./settings-store";

import { vmProviders } from "./vm-provider-tokens";
export const MEMBER_VM_PROVIDERS = vmProviders().flatMap((p) =>
  "member" in p && p.member ? [p.id] : [],
);
export type MemberVmProviderName = (typeof MEMBER_VM_PROVIDERS)[number];

export type MemberVmSize = {
  cpu?: number;
  memoryGb?: number;
  diskGb?: number;
  image?: string;
  pool?: string;
};

export type VmSizes = {
  // Why: Read only so that an old saved value still loads; it is dropped from storage at startup.
  provider?: MemberVmProviderName;
  offProviders?: string[];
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
      !value.every(
        (id) =>
          typeof id === "string" &&
          /^[a-z][a-z0-9-]{0,63}$/.test(id) &&
          !["host", "constructor", "tailscale"].includes(id),
      )
    )
      throw new Error("Saved settings vm_sizes.off_providers must be a list of VM provider names");
    settings.offProviders = [...new Set(value as string[])];
    return;
  }
  throw new Error(
    `Saved settings have an unknown key: vm_sizes.${key} (use provider, off_providers)`,
  );
}

export function memberVmSection(
  settings: VmSizes | undefined,
): Record<string, unknown> | undefined {
  const section: Record<string, unknown> = {
    ...(settings?.offProviders?.length ? { off_providers: settings.offProviders } : {}),
  };
  return Object.keys(section).length ? section : undefined;
}

const BOAT_SIZES = boatCatalogue.sizes().map(({ cpu, memoryGb }) => [cpu, memoryGb] as const);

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
