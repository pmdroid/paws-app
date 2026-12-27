import type { SettingSections } from "./settings-store";
import { withoutLegacyMemberVm } from "./vm-options-migration";
import { vmProviders } from "./vm-provider-tokens";

export const MEMBER_VM_PROVIDERS = vmProviders().flatMap((p) =>
  "member" in p && p.member ? [p.id] : [],
);
export type MemberVmProviderName = (typeof MEMBER_VM_PROVIDERS)[number];

export type VmSizes = {
  // Why: Read only so that an old saved value still loads; it is dropped from storage at startup.
  provider?: MemberVmProviderName;
  offProviders?: string[];
};

export function assignMemberVmKey(settings: VmSizes, key: string, value: unknown): void {
  if (key === "provider") {
    if (!(MEMBER_VM_PROVIDERS as readonly unknown[]).includes(value))
      throw new Error(
        `Saved settings vm_sizes.provider must be ${MEMBER_VM_PROVIDERS.join(" or ")}`,
      );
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
