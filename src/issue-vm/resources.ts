import type { IssueVmSpec, RepositoryVmSettingFields } from "../db";
import { resolveRepositoryVmSettings, type RepositoryVm } from "../repository-config";

export const DEFAULT_ISSUE_VM: IssueVmSpec = { vcpus: 4, memoryGb: 8, diskGb: null, packages: [] };

const BOAT_SIZES = [
  [2, 4, 51],
  [4, 8, 51],
  [8, 16, 111],
  [16, 32, 251],
] as const;

type Size = readonly [cpu: number, memory: number, disk?: number | undefined];

const compareSizes = ([c1, m1, d1]: Size, [c2, m2, d2]: Size) =>
  c1 - c2 || m1 - m2 || (d1 ?? 0) - (d2 ?? 0);

export function largestIssueVmSize(sizes: readonly Size[]) {
  const size = sizes.toSorted(compareSizes).at(-1);
  return size ? `${size[0]}/${size[1]}/${size[2] ?? "unknown"}` : "none";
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

export function fits([cpu, memory, disk]: Size, spec: IssueVmSpec) {
  return (
    cpu >= spec.vcpus &&
    memory >= spec.memoryGb &&
    (disk === undefined || disk >= (spec.diskGb ?? 0))
  );
}

export const largestBoatSize = BOAT_SIZES[BOAT_SIZES.length - 1]!;

export function boatIssueVmFits(spec: IssueVmSpec) {
  return fits(largestBoatSize, spec);
}

export function boatIssueVmSize(spec: IssueVmSpec) {
  const size = BOAT_SIZES.find((candidate) => fits(candidate, spec));
  if (!size) throw new IssueVmTooLargeError(spec, largestIssueVmSize(BOAT_SIZES));
  return { cpu: size[0], memoryGb: size[1] };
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

export function smallestIssueVmSize(sizes: readonly Size[], spec: IssueVmSpec) {
  const fit = sizes.filter((size) => fits(size, spec)).sort(compareSizes)[0];
  if (!fit) throw new IssueVmTooLargeError(spec, largestIssueVmSize(sizes));
  const diskGb = spec.diskGb;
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
