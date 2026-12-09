import type { IssueVm, IssueVmSpec } from "../db";
import { APT_DPKG_OPTIONS, type InstaBoxSpec } from "../provisioning";
import { resolveRepositoryVmSettings, type RepositoryVm } from "../repository-config";

export const DEFAULT_ISSUE_VM: IssueVmSpec = { vcpus: 4, memoryGb: 8, diskGb: null, packages: [] };

type Size = { vcpus: number; memoryGb: number; diskGb: number };
type CatalogSize = Size & { hourlyUsd: number; stoppedHourlyUsd: number };
type CloudProvider = Exclude<IssueVm["provider"], "host">;

const EXE_DEV_DEFAULT_DISK_GB = 25;

function exeDevSize(vcpus: number, diskGb = EXE_DEV_DEFAULT_DISK_GB): CatalogSize {
  return {
    vcpus,
    memoryGb: vcpus * 2,
    diskGb,
    hourlyUsd: (vcpus / 2) * 0.105 + ((diskGb - EXE_DEV_DEFAULT_DISK_GB) * 0.08) / 730.5,
    stoppedHourlyUsd: (diskGb * 0.08) / 730.5,
  };
}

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
    "exe-dev": [1, 2, 4, 8, 16, 32].map((vcpus) => exeDevSize(vcpus)),
    boat: [
      { vcpus: 2, memoryGb: 4, diskGb: 51, hourlyUsd: 0.018, stoppedHourlyUsd: 0 },
      { vcpus: 4, memoryGb: 8, diskGb: 51, hourlyUsd: 0.036, stoppedHourlyUsd: 0 },
      { vcpus: 8, memoryGb: 16, diskGb: 111, hourlyUsd: 0.072, stoppedHourlyUsd: 0 },
      { vcpus: 16, memoryGb: 32, diskGb: 251, hourlyUsd: 0.2, stoppedHourlyUsd: 0 },
    ],
    instabox: [2, 4, 8, 16, 32].map((vcpus) => instaboxSize(vcpus, vcpus * 2)),
  } satisfies Record<CloudProvider, readonly CatalogSize[]>,
};

export const EXE_DEV_ISSUE_VM_LIMITS = ISSUE_VM_CATALOG.sizes["exe-dev"].map(
  ({ vcpus, memoryGb }) => ({ vcpus, memoryGb, diskGb: 1000 }),
);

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

export function exeDevIssueVmSize(spec: IssueVmSpec) {
  const size = smallestIssueVmSize(EXE_DEV_ISSUE_VM_LIMITS, spec);
  return (
    size && exeDevSize(size.vcpus, Math.max(EXE_DEV_DEFAULT_DISK_GB, Math.ceil(spec.diskGb ?? 0)))
  );
}

export function instaBoxIssueVmSizes(allowed: readonly InstaBoxSpec[], diskGb: number | null) {
  return ISSUE_VM_CATALOG.sizes.instabox.flatMap((size) => {
    const plan = allowed.find((s) => s.vcpus === size.vcpus && s.memMiB === size.memoryGb * 1024);
    if (!plan) return [];
    const disk = diskGb === null ? (plan.persistentDiskGiB ?? size.diskGb) : Math.ceil(diskGb);
    return [instaboxSize(size.vcpus, size.memoryGb, Math.max(size.diskGb, disk))];
  });
}

export function issueVmHourlyUsd({
  provider,
  spec,
  provisionedSize,
}: Pick<IssueVm, "provider" | "spec" | "provisionedSize">) {
  if (provider === "host") return null;
  const requested = spec ?? DEFAULT_ISSUE_VM;
  const sizes = ISSUE_VM_CATALOG.sizes[provider];
  if (!provisionedSize) {
    if (provider === "exe-dev") return exeDevIssueVmSize(requested)?.hourlyUsd ?? null;
    if (provider === "instabox") {
      const size = smallestIssueVmSize(sizes, { ...requested, diskGb: null });
      return size
        ? instaboxSize(
            size.vcpus,
            size.memoryGb,
            Math.max(size.diskGb, Math.ceil(requested.diskGb ?? 0)),
          ).hourlyUsd
        : null;
    }
    return smallestIssueVmSize(sizes, requested)?.hourlyUsd ?? null;
  }
  const { vcpus, memoryGb, diskGb } = provisionedSize;
  if (provider === "exe-dev") return exeDevSize(vcpus, diskGb).hourlyUsd;
  if (provider === "instabox") return instaboxSize(vcpus, memoryGb, diskGb).hourlyUsd;
  return sizes.find((row) => compareSizes(row, provisionedSize) === 0)?.hourlyUsd ?? null;
}

export function resolveIssueVm(file: RepositoryVm): IssueVmSpec {
  const { maxCpus, maxMemoryGb, pinnedCpus, pinnedMemoryGb } = resolveRepositoryVmSettings(file);
  return {
    vcpus: Math.min(
      pinnedCpus ?? file.resources?.cpus ?? DEFAULT_ISSUE_VM.vcpus,
      maxCpus ?? Infinity,
    ),
    memoryGb: Math.min(
      pinnedMemoryGb ?? file.resources?.memory_gb ?? DEFAULT_ISSUE_VM.memoryGb,
      maxMemoryGb ?? Infinity,
    ),
    diskGb: file.resources?.disk_gb ?? null,
    packages: file.packages,
  };
}

export function issueVmAptCommand(packages: string[]) {
  if (!packages.every((name) => /^[a-z0-9][a-z0-9+.-]{0,99}$/.test(name)))
    throw new Error("Invalid issue VM package");
  return [
    "{ sudo env DEBIAN_FRONTEND=noninteractive dpkg --force-confdef --force-confold --configure -a || true; }",
    "sudo apt-get update",
    `sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y ${APT_DPKG_OPTIONS} -- ${packages.join(" ")}`,
  ].join(" && ");
}
