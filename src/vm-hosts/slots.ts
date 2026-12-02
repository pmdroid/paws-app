import type { IssueVmSpec, VmHostSettings } from "../db";

export type VmHostMetrics = {
  cpuCount: number | null;
  memoryTotalBytes: number | null;
  poolBytes?: number | null;
};

export type VmHostSlotReason = "cpu" | "memory" | "disk" | "cap" | "unknown";

export type VmHostSlots = { slots: number; reason: VmHostSlotReason };

const GIB = 1024 ** 3;

const POOL_FREE_SHARE = 0.2;

function vmDiskNeedBytes(size: Pick<VmHostSettings, "vmDiskGb" | "vmMemoryGb">): number {
  return (size.vmDiskGb + size.vmMemoryGb) * GIB;
}

export function vmHostSlots(host: VmHostMetrics, size: VmHostSettings): VmHostSlots {
  if (host.cpuCount === null || host.memoryTotalBytes === null)
    return { slots: 0, reason: "unknown" };
  const cpu = Math.max(0, Math.floor((host.cpuCount - size.reserveVcpus) / size.vmVcpus));
  const memory = Math.max(
    0,
    Math.floor((host.memoryTotalBytes / GIB - size.reserveMemoryGb) / size.vmMemoryGb),
  );
  let fits: VmHostSlots =
    cpu <= memory ? { slots: cpu, reason: "cpu" } : { slots: memory, reason: "memory" };
  if (host.poolBytes !== undefined && host.poolBytes !== null) {
    const disk = Math.floor((host.poolBytes * (1 - POOL_FREE_SHARE)) / vmDiskNeedBytes(size));
    if (disk < fits.slots) fits = { slots: disk, reason: "disk" };
  }
  if (size.slotCap !== null && size.slotCap < fits.slots)
    return { slots: size.slotCap, reason: "cap" };
  return fits;
}

export function hostIssueVmSize(spec: IssueVmSpec, host: VmHostSettings) {
  return {
    vcpus: Math.ceil(spec.vcpus),
    memoryGb: Math.ceil(spec.memoryGb),
    diskGb: Math.max(host.vmDiskGb, Math.ceil(spec.diskGb ?? 0)),
  };
}

export function vmHostFits(
  host: VmHostMetrics,
  settings: VmHostSettings,
  requested: IssueVmSpec,
  live: { spec: IssueVmSpec | null }[],
): boolean {
  const size = hostIssueVmSize(requested, settings);
  if (size.vcpus > 32 || size.memoryGb > 128 || size.diskGb > 500) return false;
  if (live.length >= Math.min(settings.slotCap ?? 254, 254)) return false;
  const used = live.map(({ spec }) =>
    spec
      ? hostIssueVmSize(spec, settings)
      : {
          vcpus: settings.vmVcpus,
          memoryGb: settings.vmMemoryGb,
          diskGb: settings.vmDiskGb,
        },
  );
  for (const vm of used) {
    size.vcpus += vm.vcpus;
    size.memoryGb += vm.memoryGb;
    size.diskGb += vm.diskGb;
  }
  return (
    vmHostSlots(host, {
      ...settings,
      vmVcpus: size.vcpus,
      vmMemoryGb: size.memoryGb,
      vmDiskGb: size.diskGb,
    }).slots > 0
  );
}
