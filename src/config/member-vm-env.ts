import type { EnvSource } from "./env";
import { checkMemberVmSize, type MemberVmProviderName, type MemberVmSize } from "./member-vm";

type MemberVmSizes = Partial<Record<MemberVmProviderName, MemberVmSize>>;

export function readMemberVmSizes(env: EnvSource): MemberVmSizes {
  const sizes: MemberVmSizes = {};
  const prefixes = {
    "exe-dev": "PAWS_MEMBER_VM_EXE_DEV",
    boat: "PAWS_MEMBER_VM_BOAT",
    instabox: "PAWS_MEMBER_VM_INSTABOX",
  } as const;
  for (const provider of ["exe-dev", "boat", "instabox"] as const) {
    const prefix = prefixes[provider];
    const cpuKey = `${prefix}_CPU`;
    const memoryKey = `${prefix}_MEMORY_GB`;
    const cpu = readCount(env, cpuKey);
    const memoryGb = readCount(env, memoryKey);
    const diskGb = provider === "boat" ? undefined : readCount(env, `${prefix}_DISK_GB`);
    if (provider !== "exe-dev" && (cpu === undefined) !== (memoryGb === undefined))
      throw new Error(`Set both ${cpuKey} and ${memoryKey}, or leave both unset.`);
    if (cpu === undefined && memoryGb === undefined && diskGb === undefined) continue;
    const size = {
      ...(cpu === undefined ? {} : { cpu }),
      ...(memoryGb === undefined ? {} : { memoryGb }),
      ...(diskGb === undefined ? {} : { diskGb }),
    };
    try {
      checkMemberVmSize(provider, size);
    } catch (error) {
      throw new Error(`${cpuKey} and ${memoryKey}: ${(error as Error).message}`, { cause: error });
    }
    sizes[provider] = size;
  }
  return sizes;
}

function readCount(env: EnvSource, key: string): number | undefined {
  const value = env[key];
  if (value === undefined) return undefined;
  const count = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(count) || count <= 0)
    throw new Error(`${key} must be a positive whole number.`);
  return count;
}
