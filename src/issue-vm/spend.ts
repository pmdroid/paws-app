import {
  hetznerAllocationIntervalsSteps,
  issueVmAwakeIntervalsSteps,
  issueVmSpendSettingsSteps,
  type IssueVmProvider,
  type Q,
} from "../db";

import { issueVmHourlyUsd } from "./resources";

export const DEFAULT_MONTHLY_LIMIT_USD = 50;
export type PricedIssueVmProvider = Extract<IssueVmProvider, "exe-dev" | "boat">;

const HOUR = 3_600_000;
const MICRO = 1_000_000;

export type IssueVmSpendLimit = {
  monthlyLimitUsd: number;
  snapshots: Record<Exclude<PricedIssueVmProvider, "exe-dev">, string | null>;
};

export type IssueVmSpendCheck =
  | { ok: true }
  | { ok: false; reason: "spend_limit"; spentUsd: number; limitUsd: number; message: string };

function monthBounds(at: number) {
  const date = new Date(at);
  const from = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  const to = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
  return { month: new Date(from).toISOString().slice(0, 7), from, to };
}

export function* issueVmSpendLimitSteps(q: Q, workspaceId: string) {
  const row = yield* issueVmSpendSettingsSteps(q, workspaceId);
  return {
    monthlyLimitUsd: row?.monthlyLimitUsd ?? DEFAULT_MONTHLY_LIMIT_USD,
    snapshots: { boat: row?.boatSnapshot ?? null },
  } satisfies IssueVmSpendLimit;
}

export function* issueVmSpendSteps(q: Q, { workspaceId, at }: { workspaceId: string; at: number }) {
  const limit = yield* issueVmSpendLimitSteps(q, workspaceId);
  const { month, from, to } = monthBounds(at);
  const until = Math.min(to, at);
  const intervals = yield* issueVmAwakeIntervalsSteps(q, { workspaceId, from, to: until });
  let spentUsd = 0;
  for (const interval of intervals) {
    // Hetzner's awake intervals still describe uptime, not what is billed.
    if (interval.provider === "host" || String(interval.provider) === "hetzner") continue;
    const start = Math.max(interval.startedAt, from);
    const end = Math.min(interval.endedAt ?? until, until);
    const price = interval.hourlyUsd ?? issueVmHourlyUsd(interval) ?? 0;
    if (end > start) spentUsd += ((end - start) / HOUR) * price;
  }
  const allocations = yield* hetznerAllocationIntervalsSteps(q, { workspaceId, from, to: until });
  for (const allocation of allocations) {
    if (allocation.cleanup === "not_allocated") continue;
    const start = Math.max(allocation.startedAt, from);
    const end = Math.min(allocation.endedAt ?? until, until);
    if (
      end > start ||
      (end === start &&
        (allocation.endedAt === null ||
          (allocation.cleanup === "deleted" && allocation.startedAt === start)))
    ) {
      // Charge a conservative whole-hour ceiling, clipping to this UTC calendar month.
      spentUsd +=
        (Math.max(1, Math.ceil((end - start) / HOUR)) * allocation.hourlyUsdMicros) / MICRO;
    }
  }
  return { ...limit, month, spentUsd: Math.round(spentUsd * MICRO) / MICRO, prices: defaultPrices };
}

const defaultPrices = {
  "exe-dev": issueVmHourlyUsd({ provider: "exe-dev" }),
  boat: issueVmHourlyUsd({ provider: "boat" }),
};
const dollars = (value: number) => `$${value.toFixed(2)}`;

export function* issueVmSpendCheckSteps(
  q: Q,
  input: { workspaceId: string; provider: IssueVmProvider; at: number },
) {
  if (input.provider === "host") return { ok: true } satisfies IssueVmSpendCheck;
  const spend = yield* issueVmSpendSteps(q, input);
  if (spend.spentUsd >= spend.monthlyLimitUsd)
    return {
      ok: false,
      reason: "spend_limit",
      spentUsd: spend.spentUsd,
      limitUsd: spend.monthlyLimitUsd,
      message: `Monthly issue VM spend limit reached (${dollars(spend.spentUsd)} of ${dollars(spend.monthlyLimitUsd)})`,
    } satisfies IssueVmSpendCheck;
  return { ok: true } satisfies IssueVmSpendCheck;
}
