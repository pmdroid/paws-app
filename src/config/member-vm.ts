import { KNOWN_VMS } from "../plugins";

export const MEMBER_VM_PROVIDERS = KNOWN_VMS.flatMap((p) => ("member" in p ? [p.id] : []));
export type MemberVmProviderName = (typeof MEMBER_VM_PROVIDERS)[number];

export type VmSizes = {
  offProviders?: string[];
};

export function assignMemberVmKey(settings: VmSizes, key: string, value: unknown): void {
  if (key === "off_providers") {
    if (
      !Array.isArray(value) ||
      !value.every(
        (id) =>
          typeof id === "string" &&
          /^[a-z][a-z0-9-]{0,63}$/.test(id) &&
          !["host", "constructor"].includes(id),
      )
    )
      throw new Error("Saved settings vm_sizes.off_providers must be a list of VM provider names");
    settings.offProviders = [...new Set(value as string[])];
    return;
  }
  throw new Error(`Saved settings have an unknown key: vm_sizes.${key} (use off_providers)`);
}

export function memberVmSection(
  settings: VmSizes | undefined,
): Record<string, unknown> | undefined {
  const section: Record<string, unknown> = {
    ...(settings?.offProviders?.length ? { off_providers: settings.offProviders } : {}),
  };
  return Object.keys(section).length ? section : undefined;
}
