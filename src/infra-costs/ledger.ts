import { issueVmAwakeRate } from "../issue-vm";
import {
  infraUsageSteps,
  lockInfraCostDaySteps,
  replaceInfraCostsSteps,
  type Db,
  type InfraCostRow,
} from "../db";

export const DAY_MS = 86_400_000;
const MICRO = 1_000_000;

type Attribution = Pick<
  InfraCostRow,
  "itemId" | "ownerUserId" | "linearProjectId" | "linearProjectName" | "repository"
>;

function attribution(item: Attribution): Attribution {
  const { itemId, ownerUserId, linearProjectId, linearProjectName, repository } = item;
  return { itemId, ownerUserId, linearProjectId, linearProjectName, repository };
}

function duration(interval: { startedAt: number; endedAt: number | null }, from: number) {
  const to = from + DAY_MS;
  return Math.max(0, Math.min(interval.endedAt ?? to, to) - Math.max(interval.startedAt, from));
}

const seconds = (ms: number) => BigInt(Math.round(ms / 1000));

export async function writeInfraCostDay(store: Db, from: number, missingOnly = false) {
  const day = new Date(from).toISOString().slice(0, 10);
  await store.transaction(function* (q) {
    yield* lockInfraCostDaySteps(q, day);
    const { vms, allocations } = yield* infraUsageSteps(q, from, from + DAY_MS);
    const vmUsage = new Map<string, { row: InfraCostRow; ms: number; micros: number }>();
    for (const interval of vms) {
      const ms = duration(interval, from);
      // Why: A VM host is a runner the workspace owns. No plugin prices it, so its VMs cost nothing here.
      if (ms === 0 || interval.provider === "host") continue;
      const hourlyUsd = issueVmAwakeRate(interval, q.vmProviders);
      if (hourlyUsd === null || hourlyUsd === "allocation") continue;
      let entry = vmUsage.get(interval.vmId);
      if (!entry) {
        entry = {
          row: {
            ...attribution(interval),
            ownerUserId: interval.memberUserId,
            day,
            kind: "issue_vm",
            sourceId: interval.vmId,
            provider: interval.provider,
            seconds: 0n,
            amountMicros: 0n,
          },
          ms: 0,
          micros: 0,
        };
        vmUsage.set(interval.vmId, entry);
      }
      entry.ms += ms;
      entry.micros += (ms / 3_600_000) * hourlyUsd * MICRO;
    }

    const rows: InfraCostRow[] = [];
    for (const { row, ms, micros } of vmUsage.values()) {
      rows.push({ ...row, seconds: seconds(ms), amountMicros: BigInt(Math.round(micros)) });
    }
    // Why: Monthly billing rounds up partial hours once. Charge only newly started hours each day.
    const date = new Date(from);
    const month = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
    for (const allocation of allocations) {
      const start = Math.max(month, allocation.startedAt);
      const end = Math.min(from + DAY_MS, allocation.endedAt ?? from + DAY_MS);
      const previous = Math.max(0, Math.ceil((from - start) / 3_600_000));
      const hours = Math.max(1, Math.ceil((end - start) / 3_600_000)) - previous;
      rows.push({
        ...attribution(allocation),
        ownerUserId: allocation.memberUserId,
        day,
        kind: "issue_vm",
        sourceId: allocation.vmId,
        provider: allocation.provider,
        seconds: seconds(duration(allocation, from)),
        amountMicros: BigInt(hours) * BigInt(allocation.hourlyUsdMicros),
      });
    }
    yield* replaceInfraCostsSteps(q, day, rows, missingOnly);
  });
}
