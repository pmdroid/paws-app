import type { IssueVmSpec, RepositoryVmSettingFields } from "../db";
import type { RepositoryVm } from "../repository-config";

export const DEFAULT_ISSUE_VM: IssueVmSpec = { vcpus: 4, memoryGb: 8, diskGb: null, packages: [] };

const BOAT_SIZES = [
  [2, 4, 51],
  [4, 8, 51],
  [8, 16, 111],
  [16, 32, 251],
] as const;

export function boatIssueVmSize({ vcpus, memoryGb, diskGb }: IssueVmSpec) {
  const size = BOAT_SIZES.find(
    ([cpu, memory, disk]) => cpu >= vcpus && memory >= memoryGb && disk >= (diskGb ?? 0),
  );
  if (!size)
    throw new Error(
      `No boat issue VM size fits ${vcpus} vCPU / ${memoryGb} GB / ${diskGb ?? 0} GB disk`,
    );
  return { cpu: size[0], memoryGb: size[1] };
}

export function resolveIssueVm(file: RepositoryVm, setting?: RepositoryVmSettingFields) {
  const size = {
    vcpus: setting?.pinnedCpus ?? file.resources?.cpus ?? DEFAULT_ISSUE_VM.vcpus,
    memoryGb: setting?.pinnedMemoryGb ?? file.resources?.memory_gb ?? DEFAULT_ISSUE_VM.memoryGb,
    diskGb: file.resources?.disk_gb ?? null,
  };
  const maxCpus = setting?.maxCpus ?? Infinity;
  const maxMemory = setting?.maxMemoryGb ?? Infinity;
  if (size.vcpus > maxCpus || size.memoryGb > maxMemory)
    return {
      wait: `VM request ${size.vcpus}/${size.memoryGb} exceeds this repository's cap ${setting?.maxCpus ?? "unlimited"}/${setting?.maxMemoryGb ?? "unlimited"}; raise the cap in Settings › Repositories`,
    };
  if (file.error) return { wait: file.error };
  return { spec: { ...size, packages: file.packages } satisfies IssueVmSpec };
}

export function smallestIssueVmSize(
  sizes: readonly (readonly [number, number])[],
  { vcpus, memoryGb, diskGb }: IssueVmSpec,
) {
  const fit = sizes
    .filter(([cpu, memory]) => cpu >= vcpus && memory >= memoryGb)
    .sort(([c1, m1], [c2, m2]) => c1 - c2 || m1 - m2)[0];
  if (!fit) throw new Error(`No issue VM size fits ${vcpus} vCPU / ${memoryGb} GB`);
  return {
    cpu: fit[0],
    memoryGb: fit[1],
    ...(diskGb === null ? {} : { diskGb: Math.ceil(diskGb) }),
  };
}

export function issueVmAptCommand(packages: string[]) {
  if (!packages.every((name) => /^[a-z0-9][a-z0-9+.-]{0,99}$/.test(name)))
    throw new Error("Invalid issue VM package");
  return `sudo apt-get update && sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y -- ${packages.join(" ")}`;
}
