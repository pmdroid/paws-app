import { and, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";
import type { Q } from "./db";
import type { infraCost } from "./schema-pg";

export type InfraCostRow = typeof infraCost.$inferInsert;

export function* listRunnerPricesSteps(q: Q, workspaceId: string) {
  const { runner, runnerPrice } = q.t;
  return yield* q.all(
    q.orm
      .select({ runnerId: runner.id, name: runner.name, monthlyMicros: runnerPrice.monthlyMicros })
      .from(runner)
      .leftJoin(runnerPrice, eq(runnerPrice.runnerId, runner.id))
      .where(eq(runner.workspaceId, workspaceId))
      .orderBy(runner.name, runner.id),
  );
}

export function* setRunnerPriceSteps(
  q: Q,
  input: {
    workspaceId: string;
    runnerId: string;
    monthlyMicros: bigint | null;
    userId: string;
    now: number;
  },
) {
  const { runner, runnerPrice } = q.t;
  const { runnerId, monthlyMicros, userId, now } = input;
  const found = yield* q.one(
    q.orm
      .select({ id: runner.id })
      .from(runner)
      .where(and(eq(runner.id, runnerId), eq(runner.workspaceId, input.workspaceId)))
      .for("update"),
  );
  if (!found) return false;
  if (monthlyMicros === null) {
    yield* q.exec(q.orm.delete(runnerPrice).where(eq(runnerPrice.runnerId, runnerId)));
  } else {
    const price = { monthlyMicros, updatedAt: now, updatedBy: userId };
    yield* q.exec(
      q.orm
        .insert(runnerPrice)
        .values({ runnerId, ...price })
        .onConflictDoUpdate({ target: runnerPrice.runnerId, set: price }),
    );
  }
  return true;
}

export function* beginInfraCostDaySteps(q: Q, day: string, missingOnly: boolean) {
  const { infraCostDay } = q.t;
  const insert = q.orm.insert(infraCostDay).values({ day });
  const marked = yield* q.one(
    (missingOnly
      ? insert.onConflictDoNothing()
      : insert.onConflictDoUpdate({ target: infraCostDay.day, set: { day } })
    ).returning({ day: infraCostDay.day }),
  );
  return marked !== undefined;
}

export function* pricedRunnersSteps(q: Q) {
  const { runnerPrice, runnerCapacity } = q.t;
  return yield* q.all(
    q.orm
      .select({
        runnerId: runnerPrice.runnerId,
        monthlyMicros: runnerPrice.monthlyMicros,
        capacity: runnerCapacity.capacity,
      })
      .from(runnerPrice)
      .leftJoin(runnerCapacity, eq(runnerCapacity.runnerId, runnerPrice.runnerId)),
  );
}

export function* infraUsageSteps(q: Q, from: number, to: number, runnerIds: string[]) {
  const {
    runnerExecutionUsage: usage,
    issueVm: vm,
    issueVmAwake: awake,
    issueVmSpend,
    workItem,
    workItemRepository,
  } = q.t;
  const item = {
    itemId: workItem.id,
    ownerUserId: workItem.ownerUserId,
    linearProjectId: workItem.linearProjectId,
    linearProjectName: workItem.linearProjectName,
    repository: sql<
      string | null
    >`${workItemRepository.owner} || '/' || ${workItemRepository.repo}`,
  };
  const executions = yield* q.all(
    q.orm
      .select({
        ...item,
        runnerId: usage.runnerId,
        startedAt: usage.startedAt,
        endedAt: usage.endedAt,
      })
      .from(usage)
      .innerJoin(workItem, eq(workItem.id, usage.itemId))
      .leftJoin(workItemRepository, eq(workItemRepository.itemId, workItem.id))
      .where(
        and(
          inArray(usage.runnerId, runnerIds),
          lt(usage.startedAt, to),
          or(isNull(usage.endedAt), gt(usage.endedAt, from)),
        ),
      ),
  );
  const vms = yield* q.all(
    q.orm
      .select({
        ...item,
        memberUserId: vm.memberUserId,
        vmId: vm.id,
        provider: vm.provider,
        hostRunnerId: vm.hostRunnerId,
        startedAt: awake.startedAt,
        endedAt: awake.endedAt,
        hourlyUsd: awake.hourlyUsd,
        boatHourlyUsd: issueVmSpend.boatHourlyUsd,
        instaboxHourlyUsd: issueVmSpend.instaboxHourlyUsd,
      })
      .from(awake)
      .innerJoin(vm, eq(vm.id, awake.issueVmId))
      .innerJoin(workItem, eq(workItem.id, vm.itemId))
      .leftJoin(workItemRepository, eq(workItemRepository.itemId, workItem.id))
      .leftJoin(issueVmSpend, eq(issueVmSpend.workspaceId, vm.workspaceId))
      .where(and(lt(awake.startedAt, to), or(isNull(awake.endedAt), gt(awake.endedAt, from))))
      .orderBy(awake.id),
  );
  return { executions, vms };
}

export function* replaceInfraCostsSteps(q: Q, day: string, rows: InfraCostRow[]) {
  const { infraCost } = q.t;
  yield* q.exec(q.orm.delete(infraCost).where(eq(infraCost.day, day)));
  for (let offset = 0; offset < rows.length; offset += 1000) {
    yield* q.exec(q.orm.insert(infraCost).values(rows.slice(offset, offset + 1000)));
  }
}
