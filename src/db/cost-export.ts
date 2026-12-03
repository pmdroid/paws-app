import { and, desc, eq, getTableColumns, gt, gte, lt, ne, or, sql } from "drizzle-orm";
import type { Q } from "./db";
import { agentUsage, costExportRun, infraCost } from "./schema-pg";

const PAGE_SIZE = 4096;

export const costExportColumns = {
  agent_usage: getTableColumns(agentUsage),
  infra_cost: getTableColumns(infraCost),
};

type Run = typeof costExportRun.$inferSelect;

export function* startCostExportSteps(q: Q, run: typeof costExportRun.$inferInsert) {
  yield* q.exec(q.orm.insert(costExportRun).values(run));
}

export function* finishCostExportSteps(
  q: Q,
  id: string,
  result: Pick<Run, "finishedAt" | "status" | "error" | "files" | "rows">,
) {
  return (yield* q.one(
    q.orm.update(costExportRun).set(result).where(eq(costExportRun.id, id)).returning(),
  ))!;
}

export function* costExportRunsSteps(q: Q, workspaceId: string) {
  return yield* q.all(
    q.orm
      .select()
      .from(costExportRun)
      .where(eq(costExportRun.workspaceId, workspaceId))
      .orderBy(desc(costExportRun.startedAt), desc(costExportRun.id))
      .limit(50),
  );
}

export function* lastScheduledCostExportSteps(q: Q, workspaceId: string) {
  const { workspaceId: workspace, trigger, status, startedAt, id } = costExportRun;
  const where = and(eq(workspace, workspaceId), eq(trigger, "schedule"), ne(status, "running"));
  const query = q.orm.select().from(costExportRun).where(where);
  return yield* q.one(query.orderBy(desc(startedAt), desc(id)).limit(1));
}

export function* costExportWorkspacesSteps(q: Q) {
  const { workspace } = q.t;
  return yield* q.all(q.orm.select({ id: workspace.id }).from(workspace));
}

export function* costExportUsagePageSteps(
  q: Q,
  workspaceId: string,
  from: number,
  to: number,
  after?: string,
) {
  return yield* q.all(
    q.orm
      .select()
      .from(agentUsage)
      .where(
        and(
          eq(agentUsage.workspaceId, workspaceId),
          gte(agentUsage.observedAt, from),
          lt(agentUsage.observedAt, to),
          after === undefined ? undefined : gt(agentUsage.id, after),
        ),
      )
      .orderBy(agentUsage.id)
      .limit(PAGE_SIZE),
  );
}

export type CostExportUsageRow = typeof agentUsage.$inferSelect;
export type CostExportInfraRow = typeof infraCost.$inferSelect;

export function* costExportInfraPageSteps(
  q: Q,
  workspaceId: string,
  day: string,
  after?: CostExportInfraRow,
) {
  const { runner, issueVm } = q.t;
  const hasItem = sql`${infraCost.itemId} is not null`;
  const item = sql`coalesce(${infraCost.itemId}, '')`;
  return yield* q.all(
    q.orm
      .select(getTableColumns(infraCost))
      .from(infraCost)
      .leftJoin(runner, and(eq(infraCost.kind, "runner"), eq(infraCost.sourceId, runner.id)))
      .leftJoin(issueVm, and(eq(infraCost.kind, "issue_vm"), eq(infraCost.sourceId, issueVm.id)))
      .where(
        and(
          eq(infraCost.day, day),
          or(eq(runner.workspaceId, workspaceId), eq(issueVm.workspaceId, workspaceId)),
          after === undefined
            ? undefined
            : sql`
        (${infraCost.kind}, ${infraCost.sourceId}, ${hasItem}, ${item}) >
        (${after.kind}, ${after.sourceId}, ${after.itemId !== null}, ${after.itemId ?? ""})
      `,
        ),
      )
      .orderBy(infraCost.kind, infraCost.sourceId, hasItem, item)
      .limit(PAGE_SIZE),
  );
}
