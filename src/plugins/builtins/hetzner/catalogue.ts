import type { VmCatalogue } from "../../api";

// The installation's expiring allocation quote stays separate from catalogue prices.
export function hetznerCatalogue(
  size?: Readonly<{ vcpus: number; memoryGb: number; diskGb: number }>,
): VmCatalogue {
  const row = size
    ? {
        cpu: size.vcpus,
        memoryGb: size.memoryGb,
        diskGb: size.diskGb,
        hourlyUsd: null,
        stoppedHourlyUsd: null,
      }
    : null;
  return {
    pricesCheckedOn: null,
    billedWhile: "exists",
    sizes: () => (row ? [row] : []),
    smallest: ({ cpu = 0, memoryGb = 0, diskGb = 0 }) =>
      row && row.cpu >= cpu && row.memoryGb >= memoryGb && row.diskGb >= diskGb ? row : null,
    price: () => null,
  };
}
