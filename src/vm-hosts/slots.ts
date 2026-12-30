import type { IssueVmSpec } from "../db";

type VmRequest = Pick<IssueVmSpec, "vcpus" | "memoryGb" | "diskGb">;

export type VmHostMetrics = {
  cpuCount: number | null;
  memoryTotalBytes: number | null;
};

export const MICROVM_SIZES = {
  vcpus: [2, 4, 8, 16, 32],
  memoryGb: [4, 8, 16, 32, 64, 128],
} as const;

/* Why: The host's own system needs a share of the machine, so its VMs never get all of it. */
export const VM_HOST_RESERVE = { vcpus: 4, memoryGb: 8 } as const;

/* Why: Each VM on a host has its own subnet, 10.199.<slot>.0/24, and the slots go from 1 to 254. */
export const VM_HOST_MAX_VMS = 254;

/* Why: The disk of a VM whose repository asks for none. */
export const DEFAULT_VM_DISK_GB = 30;
const MIN_VM_DISK_GB = 10;
export const MAX_VM_DISK_GB = 500;

/* Why: The size of a VM that has no saved request. */
export const UNREQUESTED_VM_SIZE = {
  vcpus: 2,
  memoryGb: 4,
  diskGb: DEFAULT_VM_DISK_GB,
} as const;

const GIB = 1024 ** 3;

/* Invariant: Null until the runner has reported its CPUs and memory. */
export function vmHostRoom({ cpuCount, memoryTotalBytes }: VmHostMetrics) {
  if (cpuCount === null || memoryTotalBytes === null) return null;
  return {
    vcpus: Math.max(0, cpuCount - VM_HOST_RESERVE.vcpus),
    memoryGb: Math.max(0, memoryTotalBytes / GIB - VM_HOST_RESERVE.memoryGb),
  };
}

export function hostIssueVmSize(
  spec: VmRequest,
): { vcpus: number; memoryGb: number; diskGb: number } | null {
  const vcpus = MICROVM_SIZES.vcpus.find((size) => size >= spec.vcpus);
  const memoryGb = MICROVM_SIZES.memoryGb.find((size) => size >= spec.memoryGb);
  if (vcpus === undefined || memoryGb === undefined) return null;
  return {
    vcpus,
    memoryGb,
    diskGb:
      spec.diskGb === null ? DEFAULT_VM_DISK_GB : Math.max(MIN_VM_DISK_GB, Math.ceil(spec.diskGb)),
  };
}

/* Why: The machine checks its free disk itself before it makes a VM's disk. Paws doesn't know the size of that file system. */
export function vmHostFits(
  host: VmHostMetrics,
  requested: VmRequest,
  live: { spec: VmRequest | null }[],
): boolean {
  const room = vmHostRoom(host);
  const size = hostIssueVmSize(requested);
  if (!room || !size || size.diskGb > MAX_VM_DISK_GB || live.length >= VM_HOST_MAX_VMS)
    return false;
  let { vcpus, memoryGb } = size;
  for (const { spec } of live) {
    const vm = spec ? hostIssueVmSize(spec) : UNREQUESTED_VM_SIZE;
    if (!vm) return false;
    vcpus += vm.vcpus;
    memoryGb += vm.memoryGb;
  }
  return vcpus <= room.vcpus && memoryGb <= room.memoryGb;
}
