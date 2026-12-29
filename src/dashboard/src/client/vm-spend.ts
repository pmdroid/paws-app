import { settingsStatus, settingsUsage } from "./settings-markup";

export type VmSpend = { month: string; spentUsd: number | null; monthlyLimitUsd: number };

export const usd = (value: number) => `$${value.toFixed(2)}`;

function monthName(month: string) {
  const date = new Date(`${month}-01T00:00:00Z`);
  return Number.isNaN(date.getTime())
    ? month
    : date.toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}

export function vmSpendUsage(
  { month, spentUsd, monthlyLimitUsd: limit }: VmSpend,
  reached: string,
): string {
  if (spentUsd === null)
    return `<p>Unknown spend against a ${usd(limit)} limit</p><div role="alert" data-spend-unknown>${settingsStatus("attention", "Some VM costs are unknown. New cloud issue VMs are on hold until Paws can check the monthly limit.")}</div>`;
  const usage = settingsUsage({
    label: monthName(month),
    value: `${usd(spentUsd)} of ${usd(limit)}`,
    used: limit > 0 ? spentUsd : 1,
    limit: limit > 0 ? limit : 1,
  });
  return spentUsd >= limit
    ? `${usage}<div role="alert" data-spend-exhausted>${settingsStatus("bad", reached)}</div>`
    : usage;
}
