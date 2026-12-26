import {
  and,
  eq,
  gte,
  lte,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  sql,
  type SQLWrapper,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  costConditions,
  costGrouping,
  costItemKey,
  costItemLabel,
  costSum,
  noCostDimension,
  type CostQuery,
} from "./cost-query";
import type { Q, Steps } from "./db";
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
        capacity: sql<number | null>`CASE WHEN ${runner.isolation} = 'issue_vm' THEN 1
          ELSE ${runnerCapacity.capacity} END`,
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
    hetznerAllocation: allocation,
    workItem,
    workItemRepository,
  } = q.t;
  const item = {
    itemId: workItem.id,
    ownerUserId: workItem.ownerUserId,
    linearProjectId: workItem.projectId,
    linearProjectName: workItem.projectName,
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
        spec: vm.spec,
        provisionedSize: vm.provisionedSize,
      })
      .from(awake)
      .innerJoin(vm, eq(vm.id, awake.issueVmId))
      .leftJoin(allocation, eq(allocation.vmId, vm.id))
      .innerJoin(workItem, eq(workItem.id, vm.itemId))
      .leftJoin(workItemRepository, eq(workItemRepository.itemId, workItem.id))
      .where(
        and(
          isNull(allocation.vmId),
          lt(awake.startedAt, to),
          or(
            gt(awake.endedAt, from),
            and(isNull(awake.endedAt), inArray(vm.state, ["awake", "deleting"])),
          ),
        ),
      )
      .orderBy(awake.id),
  );
  const allocations = yield* q.all(
    q.orm
      .select({
        ...item,
        vmId: vm.id,
        memberUserId: vm.memberUserId,
        provider: vm.provider,
        startedAt: allocation.startedAt,
        endedAt: allocation.endedAt,
        hourlyUsdMicros: allocation.hourlyUsdMicros,
      })
      .from(allocation)
      .innerJoin(vm, eq(vm.id, allocation.vmId))
      .innerJoin(workItem, eq(workItem.id, vm.itemId))
      .leftJoin(workItemRepository, eq(workItemRepository.itemId, workItem.id))
      .where(
        and(
          isNotNull(allocation.serverId),
          lt(allocation.startedAt, to),
          or(
            isNull(allocation.endedAt),
            gt(allocation.endedAt, from),
            gte(allocation.startedAt, from),
          ),
        ),
      ),
  );
  return { executions, vms, allocations };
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

export function* aggregateInfraCostsSteps(q: Q, query: CostQuery) {
  const { infraCost: cost, runner, issueVm: vm, workItem, workspaceUser } = q.t;
  const vmRunner = alias(runner, "cost_vm_runner");
  const unused = sql`(${cost.kind} = 'runner' and ${cost.itemId} is null)`;
  const runnerId = sql`coalesce(${runner.id}, ${vm.runnerId}, ${vm.hostRunnerId})`;
  const unusedKey = (key: typeof runnerId) =>
    sql`case when ${unused} then 'unused runner time' else ${key} end`;
  const dimensions = {
    day: sql`${cost.day}::text`,
    member: cost.ownerUserId,
    project: cost.linearProjectId,
    repository: cost.repository,
    account: noCostDimension,
    agent: noCostDimension,
    model: noCostDimension,
    runner: runnerId,
    item: cost.itemId,
    kind: sql`case when ${unused} then 'unused runner time'
      when ${cost.kind} = 'runner' then 'runner' else 'vm' end`,
  };
  const key =
    query.group === "item"
      ? unusedKey(costItemKey(workItem.linearIdentifier, cost.itemId))
      : query.group === "runner"
        ? unusedKey(runnerId)
        : dimensions[query.group];
  const labels: Partial<Record<CostQuery["group"], SQLWrapper>> = {
    member: sql`coalesce(nullif(btrim(${workspaceUser.name}), ''), ${workspaceUser.email})`,
    project: cost.linearProjectName,
    runner: sql`case when not ${unused} then coalesce(${runner.name}, ${vmRunner.name}) end`,
    item: query.group === "item" ? costItemLabel(q) : noCostDimension,
  };
  const grouping = costGrouping(key, cost.kind, labels[query.group] ?? noCostDimension);
  return yield* q.all(
    q.orm
      .select({
        ...grouping.selection,
        kind: cost.kind,
        micros: costSum(cost.amountMicros),
        seconds: costSum(cost.seconds),
      })
      .from(cost)
      .leftJoin(workItem, eq(workItem.id, cost.itemId))
      .leftJoin(workspaceUser, eq(workspaceUser.id, cost.ownerUserId))
      .leftJoin(runner, and(sql`${cost.kind} = 'runner'`, eq(runner.id, cost.sourceId)))
      .leftJoin(vm, and(sql`${cost.kind} = 'issue_vm'`, eq(vm.id, cost.sourceId)))
      .leftJoin(vmRunner, and(eq(vmRunner.id, runnerId), eq(vmRunner.workspaceId, vm.workspaceId)))
      .where(
        and(
          or(eq(runner.workspaceId, query.workspaceId), eq(vm.workspaceId, query.workspaceId)),
          gte(cost.day, query.from),
          lte(cost.day, query.to),
          ...costConditions(query, dimensions),
        ),
      )
      .groupBy(grouping.sets),
  );
}

export type ItemInfraCostRow = {
  day: string;
  kind: "runner" | "issue_vm";
  sourceId: string;
  itemId: string;
  seconds: number;
  micros: number;
  currency: string;
};

/* Why: The daily infra cost ledger rows charged to the given items, and the ledger days written since `fromDay`, so a reader can tell a day the ledger priced at zero from one it hasn't priced yet. */
export function* listItemInfraCostsSteps(
  q: Q,
  itemIds: readonly string[],
  fromDay: string,
): Steps<{ rows: ItemInfraCostRow[]; days: string[] }> {
  if (itemIds.length === 0) return { rows: [], days: [] };
  const { infraCost: cost, infraCostDay } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        day: sql<string>`${cost.day}::text`,
        kind: cost.kind,
        sourceId: cost.sourceId,
        itemId: sql<string>`${cost.itemId}`,
        seconds: sql`${cost.seconds}`.mapWith(Number),
        micros: sql`${cost.amountMicros}`.mapWith(Number),
        currency: cost.currency,
      })
      .from(cost)
      .where(inArray(cost.itemId, [...itemIds]))
      .orderBy(cost.day, cost.kind, cost.sourceId),
  );
  const days = yield* q.all(
    q.orm
      .select({ day: sql<string>`${infraCostDay.day}::text` })
      .from(infraCostDay)
      .where(gte(infraCostDay.day, fromDay))
      .orderBy(infraCostDay.day),
  );
  return { rows, days: days.map((row) => row.day) };
}
