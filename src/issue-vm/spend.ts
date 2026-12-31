import {
  vmAllocationIntervalsSteps,
  issueVmAwakeIntervalsSteps,
  issueVmSpendSettingsSteps,
  type IssueVm,
  type Q,
} from "../db";

import { issueVmAwakeRate, issueVmHourlyUsd } from "./resources";

export const DEFAULT_MONTHLY_LIMIT_USD = 50;

const HOUR = 3_600_000;
const MICRO = 1_000_000;

export type IssueVmSpendLimit = {
  monthlyLimitUsd: number;
  memberMonthlyLimitUsd: number;
};

export type IssueVmSpendCheck =
  | { ok: true }
  | { ok: false; reason: "spend_limit"; message: string };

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
    memberMonthlyLimitUsd: row?.memberMonthlyLimitUsd ?? DEFAULT_MONTHLY_LIMIT_USD,
  } satisfies IssueVmSpendLimit;
}

function* spentSteps(
  q: Q,
  { at, ...scope }: { workspaceId: string; memberUserId?: string; at: number },
) {
  const { month, from, to } = monthBounds(at);
  const until = Math.min(to, at);
  const intervals = yield* issueVmAwakeIntervalsSteps(q, { ...scope, from, to: until });
  let spentUsd = 0;
  let incomplete = false;
  for (const interval of intervals) {
    if (interval.provider === "host") continue;
    const start = Math.max(interval.startedAt, from);
    const end = Math.min(interval.endedAt ?? until, until);
    if (end <= start) continue;
    const price = issueVmAwakeRate(interval, q.vmProviders);
    // Invariant: The interval query excludes every VM covered by an allocation.
    if (price === null || price === "allocation") incomplete = true;
    else spentUsd += ((end - start) / HOUR) * price;
  }
  const allocations = yield* vmAllocationIntervalsSteps(q, { ...scope, from, to: until });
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
  return { month, spentUsd: incomplete ? null : Math.round(spentUsd * MICRO) / MICRO };
}

export function* issueVmSpendSteps(q: Q, { workspaceId, at }: { workspaceId: string; at: number }) {
  return {
    ...(yield* issueVmSpendLimitSteps(q, workspaceId)),
    ...(yield* spentSteps(q, { workspaceId, at })),
    prices: Object.fromEntries(
      (q.vmProviders ?? [])
        .filter((p) => p.catalogue.billedWhile === "awake")
        .map(({ id: provider }) => [provider, issueVmHourlyUsd({ provider }, q.vmProviders)]),
    ),
  };
}

export function* issueVmMemberSpendSteps(
  q: Q,
  { workspaceId, memberUserId, at }: { workspaceId: string; memberUserId: string; at: number },
) {
  return {
    monthlyLimitUsd: (yield* issueVmSpendLimitSteps(q, workspaceId)).memberMonthlyLimitUsd,
    ...(yield* spentSteps(q, { workspaceId, memberUserId, at })),
  };
}

export type IssueVmSpendRequest = Pick<
  IssueVm,
  "workspaceId" | "provider" | "spec" | "provisionedSize"
> & {
  /* Invariant: The member whose own limits count too, or null for a VM that the workspace pays for. */
  memberUserId: string | null;
  at: number;
};

const refused = (message: string) =>
  ({ ok: false, reason: "spend_limit", message }) satisfies IssueVmSpendCheck;

// Security: Everyone who can see the work reads these messages, so they name no amounts.
export function* issueVmSpendCheckSteps(q: Q, input: IssueVmSpendRequest) {
  if (input.provider === "host") return { ok: true } satisfies IssueVmSpendCheck;
  const total = yield* issueVmSpendSteps(q, input);
  if (total.spentUsd === null)
    return refused(
      "Monthly issue VM spend is unknown. Use a VM host or ask the Paws operator to restore the missing provider price.",
    );
  if (issueVmAwakeRate({ ...input, hourlyUsd: null }, q.vmProviders) === null)
    return refused(
      "The issue VM provider’s price is unknown. Check the provider before starting or waking a VM.",
    );
  const { memberUserId } = input;
  const own = memberUserId && (yield* issueVmMemberSpendSteps(q, { ...input, memberUserId }));
  if (own && (own.spentUsd === null || own.spentUsd >= own.monthlyLimitUsd))
    return refused(
      "The member this work runs for has reached their monthly cloud VM limit. An admin can change it in Workspace › Virtual machines.",
    );
  if (total.spentUsd >= total.monthlyLimitUsd)
    return refused(
      "The workspace has reached its monthly cloud VM limit. An admin can change it in Workspace › Virtual machines.",
    );
  return { ok: true } satisfies IssueVmSpendCheck;
}
