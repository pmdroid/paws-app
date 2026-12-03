import {
  infraUsageSteps,
  lockInfraCostDaySteps,
  pricedRunnersSteps,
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
    const runners = yield* pricedRunnersSteps(q, from, from + DAY_MS);
    const { executions, vms } = yield* infraUsageSteps(
      q,
      from,
      from + DAY_MS,
      runners.map((runner) => runner.runnerId),
    );
    const runnerUsage = new Map(
      runners.map(({ runnerId }) => [
        runnerId,
        new Map<string, { item: Attribution; ms: number }>(),
      ]),
    );
    function addRunnerUsage(
      runnerId: string | null,
      item: Attribution & { itemId: string },
      ms: number,
    ) {
      const byItem = runnerId === null ? undefined : runnerUsage.get(runnerId);
      if (!byItem || ms === 0) return;
      const previous = byItem.get(item.itemId);
      if (previous) previous.ms += ms;
      else byItem.set(item.itemId, { item: attribution(item), ms });
    }

    for (const interval of executions) {
      addRunnerUsage(interval.runnerId, interval, duration(interval, from));
    }
    const vmUsage = new Map<string, { row: InfraCostRow; ms: number; micros: number }>();
    for (const interval of vms) {
      const ms = duration(interval, from);
      if (ms === 0) continue;
      if (interval.provider === "host") addRunnerUsage(interval.hostRunnerId, interval, ms);
      const prices = {
        "exe-dev": interval.exeDevHourlyUsd,
        boat: interval.boatHourlyUsd,
        instabox: interval.instaboxHourlyUsd,
      };
      if (
        interval.provider !== "exe-dev" &&
        interval.provider !== "boat" &&
        interval.provider !== "instabox"
      )
        continue;
      const hourlyUsd = interval.hourlyUsd ?? prices[interval.provider];
      if (hourlyUsd === null) continue;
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
    for (const { runnerId, monthlyMicros, capacity } of runners) {
      const items = [...runnerUsage.get(runnerId)!.values()];
      const totalMs = items.reduce((sum, item) => sum + item.ms, 0);
      const capacityMs = (capacity ?? 1) * DAY_MS;
      const divisor = BigInt(Math.max(capacityMs, totalMs));
      const dailyMicros = (monthlyMicros * 12n + 182n) / 365n;
      const source = { day, kind: "runner", sourceId: runnerId } as const;
      let unusedMicros = dailyMicros;
      for (const { item, ms } of items) {
        const amountMicros = (dailyMicros * BigInt(ms)) / divisor;
        rows.push({ ...source, ...item, seconds: seconds(ms), amountMicros });
        unusedMicros -= amountMicros;
      }
      rows.push({
        ...source,
        seconds: seconds(Math.max(0, capacityMs - totalMs)),
        amountMicros: unusedMicros,
      });
    }
    yield* replaceInfraCostsSteps(q, day, rows, missingOnly);
  });
}
