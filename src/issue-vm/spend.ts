import {
  issueVmAwakeIntervalsSteps,
  issueVmSpendSettingsSteps,
  type IssueVmProvider,
  type Q,
} from "../db";

import { issueVmHourlyUsd } from "./resources";

export const DEFAULT_MONTHLY_LIMIT_USD = 50;
export type PricedIssueVmProvider = Exclude<IssueVmProvider, "host">;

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
    snapshots: { boat: row?.boatSnapshot ?? null, instabox: row?.instaboxSnapshot ?? null },
  } satisfies IssueVmSpendLimit;
}

export function* issueVmSpendSteps(q: Q, { workspaceId, at }: { workspaceId: string; at: number }) {
  const limit = yield* issueVmSpendLimitSteps(q, workspaceId);
  const { month, from, to } = monthBounds(at);
  const until = Math.min(to, at);
  const intervals = yield* issueVmAwakeIntervalsSteps(q, { workspaceId, from, to: until });
  let spentUsd = 0;
  for (const interval of intervals) {
    if (interval.provider === "host") continue;
    const start = Math.max(interval.startedAt, from);
    const end = Math.min(interval.endedAt ?? until, until);
    const price = interval.hourlyUsd ?? issueVmHourlyUsd(interval) ?? 0;
    if (end > start) spentUsd += ((end - start) / HOUR) * price;
  }
  return { ...limit, month, spentUsd: Math.round(spentUsd * MICRO) / MICRO, prices: defaultPrices };
}

const defaultPrices = {
  "exe-dev": issueVmHourlyUsd({ provider: "exe-dev" }),
  boat: issueVmHourlyUsd({ provider: "boat" }),
  instabox: issueVmHourlyUsd({ provider: "instabox" }),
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
