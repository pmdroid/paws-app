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
    userId: string | null;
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

export function* lockInfraCostDaySteps(q: Q, day: string) {
  const { infraCostDay } = q.t;
  yield* q.exec(
    q.orm
      .insert(infraCostDay)
      .values({ day })
      .onConflictDoUpdate({ target: infraCostDay.day, set: { day } }),
  );
}

export function* pricedRunnersSteps(q: Q, from: number, to: number) {
  const { runner, runnerPrice, runnerCapacity } = q.t;
  return yield* q.all(
    q.orm
      .select({
        runnerId: runnerPrice.runnerId,
        monthlyMicros: runnerPrice.monthlyMicros,
        capacity: runnerCapacity.capacity,
      })
      .from(runnerPrice)
      .innerJoin(runner, eq(runner.id, runnerPrice.runnerId))
      .leftJoin(runnerCapacity, eq(runnerCapacity.runnerId, runnerPrice.runnerId))
      .where(
        and(lt(runner.createdAt, to), or(isNull(runner.revokedAt), gt(runner.revokedAt, from))),
      ),
  );
}

export function* infraUsageSteps(q: Q, from: number, to: number, runnerIds: string[]) {
  const {
    runnerExecutionUsage: usage,
    runnerWork: work,
    runnerHelper: helper,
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
  const executionEnd =
    sql<number>`coalesce(${usage.endedAt}, ${work.endedAt}, ${work.leaseUntil}, ${helper.endedAt}, ${helper.expiresAt})`.mapWith(
      Number,
    );
  const executions = yield* q.all(
    q.orm
      .select({
        ...item,
        runnerId: usage.runnerId,
        startedAt: usage.startedAt,
        endedAt: executionEnd,
      })
      .from(usage)
      .leftJoin(work, eq(work.commandId, usage.commandId))
      .leftJoin(helper, eq(helper.id, usage.commandId))
      .innerJoin(workItem, eq(workItem.id, usage.itemId))
      .leftJoin(workItemRepository, eq(workItemRepository.itemId, workItem.id))
      .where(
        and(inArray(usage.runnerId, runnerIds), lt(usage.startedAt, to), gt(executionEnd, from)),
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
        exeDevHourlyUsd: issueVmSpend.exeDevHourlyUsd,
        boatHourlyUsd: issueVmSpend.boatHourlyUsd,
        instaboxHourlyUsd: issueVmSpend.instaboxHourlyUsd,
      })
      .from(awake)
      .innerJoin(vm, eq(vm.id, awake.issueVmId))
      .innerJoin(workItem, eq(workItem.id, vm.itemId))
      .leftJoin(workItemRepository, eq(workItemRepository.itemId, workItem.id))
      .leftJoin(issueVmSpend, eq(issueVmSpend.workspaceId, vm.workspaceId))
      .where(
        and(
          lt(awake.startedAt, to),
          or(
            gt(awake.endedAt, from),
            and(isNull(awake.endedAt), inArray(vm.state, ["awake", "deleting"])),
          ),
        ),
      )
      .orderBy(awake.id),
  );
  return { executions, vms };
}

export function* replaceInfraCostsSteps(
  q: Q,
  day: string,
  rows: InfraCostRow[],
  missingOnly: boolean,
) {
  const { infraCost } = q.t;
  if (missingOnly) {
    const saved = yield* q.all(
      q.orm
        .selectDistinct({ kind: infraCost.kind, sourceId: infraCost.sourceId })
        .from(infraCost)
        .where(eq(infraCost.day, day)),
    );
    const sources = new Set(saved.map(({ kind, sourceId }) => `${kind}:${sourceId}`));
    rows = rows.filter(({ kind, sourceId }) => !sources.has(`${kind}:${sourceId}`));
  } else yield* q.exec(q.orm.delete(infraCost).where(eq(infraCost.day, day)));
  for (let offset = 0; offset < rows.length; offset += 1000) {
    yield* q.exec(q.orm.insert(infraCost).values(rows.slice(offset, offset + 1000)));
  }
}
