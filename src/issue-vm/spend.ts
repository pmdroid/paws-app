import {
  vmAllocationIntervalsSteps,
  issueVmAwakeIntervalsSteps,
  issueVmSpendSettingsSteps,
  type IssueVm,
  type Q,
} from "../db";

import { vmProviders } from "../config";
import { ISSUE_VM_CATALOG, issueVmAwakeRate, issueVmHourlyUsd } from "./resources";

export const DEFAULT_MONTHLY_LIMIT_USD = 50;
export type PricedIssueVmProvider = keyof typeof ISSUE_VM_CATALOG.sizes;

const HOUR = 3_600_000;
const MICRO = 1_000_000;

export type IssueVmSpendLimit = {
  monthlyLimitUsd: number;
  snapshots: Record<string, string | null>;
};

export type IssueVmSpendCheck =
  | { ok: true }
  | {
      ok: false;
      reason: "spend_limit";
      spentUsd: number | null;
      limitUsd: number;
      message: string;
    };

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
    snapshots: row?.snapshots ?? {},
  } satisfies IssueVmSpendLimit;
}

export function* issueVmSpendSteps(q: Q, { workspaceId, at }: { workspaceId: string; at: number }) {
  const providers = q.vmProviders ?? vmProviders();
  const limit = yield* issueVmSpendLimitSteps(q, workspaceId);
  const { month, from, to } = monthBounds(at);
  const until = Math.min(to, at);
  const intervals = yield* issueVmAwakeIntervalsSteps(q, { workspaceId, from, to: until });
  let spentUsd = 0;
  let incomplete = false;
  for (const interval of intervals) {
    if (interval.provider === "host") continue;
    const start = Math.max(interval.startedAt, from);
    const end = Math.min(interval.endedAt ?? until, until);
    if (end <= start) continue;
    const price = issueVmAwakeRate(interval, providers);
    // Invariant: The interval query excludes every VM covered by an allocation.
    if (price === null || price === "allocation") incomplete = true;
    else spentUsd += ((end - start) / HOUR) * price;
  }
  const allocations = yield* vmAllocationIntervalsSteps(q, { workspaceId, from, to: until });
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
      spentUsd +=
        (Math.max(1, Math.ceil((end - start) / HOUR)) * allocation.hourlyUsdMicros) / MICRO;
    }
  }
  return {
    ...limit,
    month,
    spentUsd: incomplete ? null : Math.round(spentUsd * MICRO) / MICRO,
    prices: Object.fromEntries(
      providers
        .filter((p) => p.catalogue.billedWhile === "awake")
        .map(({ id: provider }) => [provider, issueVmHourlyUsd({ provider }, providers)]),
    ),
  };
}

const dollars = (value: number) => `$${value.toFixed(2)}`;

export type IssueVmSpendRequest = Pick<
  IssueVm,
  "workspaceId" | "provider" | "spec" | "provisionedSize"
> & { at: number };

export function* issueVmSpendCheckSteps(q: Q, input: IssueVmSpendRequest) {
  if (input.provider === "host") return { ok: true } satisfies IssueVmSpendCheck;
  const spend = yield* issueVmSpendSteps(q, input);
  if (spend.spentUsd === null)
    return {
      ok: false,
      reason: "spend_limit",
      spentUsd: null,
      limitUsd: spend.monthlyLimitUsd,
      message:
        "Monthly issue VM spend is unknown. Use a VM host or ask the Paws operator to restore the missing provider price.",
    } satisfies IssueVmSpendCheck;
  if (issueVmAwakeRate({ ...input, hourlyUsd: null }, q.vmProviders) === null)
    return {
      ok: false,
      reason: "spend_limit",
      spentUsd: spend.spentUsd,
      limitUsd: spend.monthlyLimitUsd,
      message:
        "The issue VM provider’s price is unknown. Check the provider before starting or waking a VM.",
    } satisfies IssueVmSpendCheck;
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
