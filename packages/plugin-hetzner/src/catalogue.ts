import type { VmCatalogue } from "../../../src/plugins/api";

export function hetznerCatalogue(
  size?: Readonly<{ vcpus: number; memoryGb: number; diskGb: number }>,
  hourlyMicros: number | null = null,
): VmCatalogue {
  // Why: A stopped server costs the same as a running one.
  const hourlyUsd = hourlyMicros === null ? null : hourlyMicros / 1_000_000;
  const row = size
    ? {
        cpu: size.vcpus,
        memoryGb: size.memoryGb,
        diskGb: size.diskGb,
        hourlyUsd,
        stoppedHourlyUsd: hourlyUsd,
      }
    : null;
  return {
    pricesCheckedOn: null,
    billedWhile: "exists",
    sizes: () => (row ? [row] : []),
    smallest: ({ cpu = 0, memoryGb = 0, diskGb = 0 }) =>
      row && row.cpu >= cpu && row.memoryGb >= memoryGb && row.diskGb >= diskGb ? row : null,
    price: ({ cpu, memoryGb, diskGb }) =>
      hourlyUsd !== null && row?.cpu === cpu && row.memoryGb === memoryGb && row.diskGb === diskGb
        ? { hourlyUsd, stoppedHourlyUsd: hourlyUsd }
        : null,
  };
}
