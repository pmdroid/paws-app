import type { VmCatalogue } from "../../../src/plugins/api";

const rows = [
  { cpu: 2, memoryGb: 4, diskGb: 51, hourlyUsd: 0.018, stoppedHourlyUsd: 0 },
  { cpu: 4, memoryGb: 8, diskGb: 51, hourlyUsd: 0.036, stoppedHourlyUsd: 0 },
  { cpu: 8, memoryGb: 16, diskGb: 111, hourlyUsd: 0.072, stoppedHourlyUsd: 0 },
  { cpu: 16, memoryGb: 32, diskGb: 251, hourlyUsd: 0.2, stoppedHourlyUsd: 0 },
] as const;
export const boatCatalogue = {
  pricesCheckedOn: "2026-12-06",
  billedWhile: "awake",
  sizes: () => rows,
  smallest: ({ cpu = 0, memoryGb = 0, diskGb = 0 }) =>
    rows.find((s) => s.cpu >= cpu && s.memoryGb >= memoryGb && s.diskGb >= diskGb) ?? null,
  price({ cpu, memoryGb, diskGb }) {
    const row = rows.find((s) => s.cpu === cpu && s.memoryGb === memoryGb && s.diskGb === diskGb);
    return row ? { hourlyUsd: row.hourlyUsd, stoppedHourlyUsd: row.stoppedHourlyUsd } : null;
  },
} satisfies VmCatalogue;
