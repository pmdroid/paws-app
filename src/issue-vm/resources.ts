import type { IssueVm, IssueVmSpec, RepositoryVmSettingFields } from "../db";
import type { InstaBoxSpec } from "../provisioning";
import { resolveRepositoryVmSettings, type RepositoryVm } from "../repository-config";

export const DEFAULT_ISSUE_VM: IssueVmSpec = { vcpus: 4, memoryGb: 8, diskGb: null, packages: [] };

type Size = { vcpus: number; memoryGb: number; diskGb: number };
type CatalogSize = Size & { hourlyUsd: number; stoppedHourlyUsd: number };
type CloudProvider = Exclude<IssueVm["provider"], "host">;

const instaboxDiskHourlyUsd = 0.00011;
function instaboxSize(vcpus: number, memoryGb: number, diskGb = 20): CatalogSize {
  const stoppedHourlyUsd = diskGb * instaboxDiskHourlyUsd;
  return {
    vcpus,
    memoryGb,
    diskGb,
    stoppedHourlyUsd,
    hourlyUsd: vcpus * 0.004 + memoryGb * 0.00225 + stoppedHourlyUsd,
  };
}

export const ISSUE_VM_CATALOG = {
  checkedAt: "2026-12-06",
  sizes: {
    "exe-dev": [1, 2, 4, 8, 16, 32].map((vcpus) => ({
      vcpus,
      memoryGb: vcpus * 2,
      diskGb: 25,
      hourlyUsd: (vcpus / 2) * 0.105,
      stoppedHourlyUsd: (25 * 0.08) / 730.5,
    })),
    boat: [
      { vcpus: 2, memoryGb: 4, diskGb: 51, hourlyUsd: 0.018, stoppedHourlyUsd: 0 },
      { vcpus: 4, memoryGb: 8, diskGb: 51, hourlyUsd: 0.036, stoppedHourlyUsd: 0 },
      { vcpus: 8, memoryGb: 16, diskGb: 111, hourlyUsd: 0.072, stoppedHourlyUsd: 0 },
      { vcpus: 16, memoryGb: 32, diskGb: 251, hourlyUsd: 0.2, stoppedHourlyUsd: 0 },
    ],
    instabox: [2, 4, 8, 16, 32].map((vcpus) => instaboxSize(vcpus, vcpus * 2)),
  } satisfies Record<CloudProvider, readonly CatalogSize[]>,
};

const compareSizes = (a: Size, b: Size) =>
  a.vcpus - b.vcpus || a.memoryGb - b.memoryGb || a.diskGb - b.diskGb;

export function largestIssueVmSize(sizes: readonly Size[]) {
  const size = sizes.toSorted(compareSizes).at(-1);
  return size ? `${size.vcpus}/${size.memoryGb}/${size.diskGb}` : "none";
}

export class IssueVmTooLargeError extends Error {
  constructor(
    { vcpus, memoryGb, diskGb }: Pick<IssueVmSpec, "vcpus" | "memoryGb" | "diskGb">,
    readonly largest: string,
  ) {
    super(
      `VM request ${vcpus} vCPU / ${memoryGb} GB / ${diskGb ?? 0} GB disk is larger than any available issue VM (largest: ${largest}); lower it in .agents/paws.yaml or add a larger provider`,
    );
  }
}

function fits(size: Size, spec: IssueVmSpec) {
  return (
    size.vcpus >= spec.vcpus && size.memoryGb >= spec.memoryGb && size.diskGb >= (spec.diskGb ?? 0)
  );
}

export function smallestIssueVmSize<T extends Size>(sizes: readonly T[], spec: IssueVmSpec) {
  return sizes.filter((size) => fits(size, spec)).sort(compareSizes)[0];
}

export function requireIssueVmSize<T extends Size>(sizes: readonly T[], spec: IssueVmSpec) {
  const size = smallestIssueVmSize(sizes, spec);
  if (!size) throw new IssueVmTooLargeError(spec, largestIssueVmSize(sizes));
  return size;
}

export function instaBoxIssueVmSizes(allowed: readonly InstaBoxSpec[]) {
  return ISSUE_VM_CATALOG.sizes.instabox.flatMap((size) => {
    const plan = allowed.find((s) => s.vcpus === size.vcpus && s.memMiB === size.memoryGb * 1024);
    return plan
      ? [instaboxSize(size.vcpus, size.memoryGb, plan.persistentDiskGiB ?? size.diskGb)]
      : [];
  });
}

export function issueVmHourlyUsd({
  provider,
  spec,
  provisionedSize,
}: Pick<IssueVm, "provider" | "spec" | "provisionedSize">) {
  if (provider === "host") return null;
  const sizes = ISSUE_VM_CATALOG.sizes[provider];
  if (spec && provider === "exe-dev") spec = { ...spec, diskGb: null };
  if (!provisionedSize)
    return smallestIssueVmSize(sizes, spec ?? DEFAULT_ISSUE_VM)?.hourlyUsd ?? null;
  const { vcpus, memoryGb, diskGb } = provisionedSize;
  if (provider === "instabox") return instaboxSize(vcpus, memoryGb, diskGb).hourlyUsd;
  return sizes.find((row) => compareSizes(row, provisionedSize) === 0)?.hourlyUsd ?? null;
}

export function resolveIssueVm(file: RepositoryVm, saved?: RepositoryVmSettingFields) {
  const { values: setting, source } = resolveRepositoryVmSettings(file, saved);
  const size = {
    vcpus: setting.pinnedCpus ?? file.resources?.cpus ?? DEFAULT_ISSUE_VM.vcpus,
    memoryGb: setting.pinnedMemoryGb ?? file.resources?.memory_gb ?? DEFAULT_ISSUE_VM.memoryGb,
    diskGb: file.resources?.disk_gb ?? null,
  };
  const maxCpus = setting.maxCpus ?? Infinity;
  const maxMemory = setting.maxMemoryGb ?? Infinity;
  if (source.maxCpus === "paws.yaml") size.vcpus = Math.min(size.vcpus, maxCpus);
  if (source.maxMemoryGb === "paws.yaml") size.memoryGb = Math.min(size.memoryGb, maxMemory);
  if (size.vcpus > maxCpus || size.memoryGb > maxMemory)
    return {
      wait: `VM request ${size.vcpus}/${size.memoryGb} exceeds this repository's cap ${setting.maxCpus ?? "unlimited"}/${setting.maxMemoryGb ?? "unlimited"}; raise the cap in Settings › Repositories`,
    };
  return { spec: { ...size, packages: file.packages } satisfies IssueVmSpec };
}

export function issueVmAptCommand(packages: string[]) {
  if (!packages.every((name) => /^[a-z0-9][a-z0-9+.-]{0,99}$/.test(name)))
    throw new Error("Invalid issue VM package");
  return `sudo apt-get update && sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y -- ${packages.join(" ")}`;
}
