import type { VmCatalogue, VmCapacity } from "../../../src/plugins/api";

const cores = [1, 2, 4, 8, 16, 32];
const included = 25;
const exeDevLimits = cores.map((cpu) => ({ cpu, memoryGb: cpu * 2, diskGb: 1000 }));
function price({ cpu, diskGb, memoryGb }: VmCapacity) {
  if (
    !cores.includes(cpu) ||
    memoryGb !== cpu * 2 ||
    !Number.isInteger(diskGb) ||
    diskGb < included ||
    diskGb > 1000
  )
    return null;
  return {
    hourlyUsd: (cpu / 2) * 0.105 + ((diskGb - included) * 0.08) / 730.5,
    stoppedHourlyUsd: (diskGb * 0.08) / 730.5,
  };
}
function size(cpu: number, diskGb: number) {
  const row = { cpu, memoryGb: cpu * 2, diskGb };
  return { ...row, ...price(row)! };
}
export const exeDevCatalogue = {
  pricesCheckedOn: "2026-12-06",
  billedWhile: "awake",
  limits: exeDevLimits,
  sizes: () => cores.map((cpu) => size(cpu, included)),
  smallest({ cpu = 0, memoryGb = 0, diskGb = 0 }) {
    const match = exeDevLimits.find(
      (s) => s.cpu >= cpu && s.memoryGb >= memoryGb && s.diskGb >= diskGb,
    );
    return match ? size(match.cpu, Math.max(included, Math.ceil(diskGb))) : null;
  },
  price,
} satisfies VmCatalogue;
