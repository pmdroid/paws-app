import { and, desc, eq, inArray, notInArray, sql } from "drizzle-orm";
import { TERMINAL_WORK_ITEM_STATES } from "../core";
import type { Q } from "./db";
import type { itemCiRun } from "./schema-pg";

export type CiRun = typeof itemCiRun.$inferSelect;
export type CiFailedJob = { name: string; tests: { name: string; location: string | null }[] };

export function* ciRunItemsSteps(q: Q, owner: string, repo: string) {
  const { workItem, workItemRepository, itemContinuation } = q.t;
  return yield* q.all(
    q.orm
      .select({
        id: workItem.id,
        linearIssueId: workItem.linearIssueId,
        linearIdentifier: workItem.linearIdentifier,
        taskKey: workItem.taskKey,
        continuesBranch: itemContinuation.branch,
      })
      .from(workItem)
      .innerJoin(workItemRepository, eq(workItem.id, workItemRepository.itemId))
      .leftJoin(itemContinuation, eq(workItem.id, itemContinuation.itemId))
      .orderBy(workItem.id)
      .where(
        and(
          sql`lower(${workItemRepository.owner}) = lower(${owner})`,
          sql`lower(${workItemRepository.repo}) = lower(${repo})`,
          notInArray(workItem.state, [...TERMINAL_WORK_ITEM_STATES, "failed"]),
        ),
      ),
  );
}

export function* recordCiRunSteps(q: Q, run: Omit<CiRun, "itemId">, itemIds: string[]) {
  const t = q.t.itemCiRun;
  return yield* q.all(
    q.orm
      .insert(t)
      .values(itemIds.map((itemId) => ({ ...run, itemId })))
      .onConflictDoUpdate({
        target: [t.itemId, t.head, t.kind],
        set: run,
        setWhere: sql`(${t.runId}, ${t.attempt}) < (excluded.run_id, excluded.attempt)
        OR (${t.runId} = excluded.run_id AND ${t.attempt} = excluded.attempt
          AND ${t.completedAt} IS NULL AND excluded.completed_at IS NOT NULL)
        OR (${t.runId} = excluded.run_id AND ${t.attempt} = excluded.attempt
          AND ${t.completedAt} IS NULL AND ${t.updatedAt} < excluded.updated_at)`,
      })
      .returning({ itemId: t.itemId }),
  );
}

export function* finishCiRunSteps(
  q: Q,
  run: Pick<CiRun, "head" | "kind" | "runId" | "attempt">,
  items: { itemId: string }[],
  failedJobs: CiFailedJob[],
) {
  const t = q.t.itemCiRun;
  yield* q.exec(
    q.orm
      .update(t)
      .set({ failedJobs })
      .where(
        and(
          inArray(
            t.itemId,
            items.map(({ itemId }) => itemId),
          ),
          eq(t.head, run.head),
          eq(t.kind, run.kind),
          eq(t.runId, run.runId),
          eq(t.attempt, run.attempt),
        ),
      ),
  );
}

export function* listItemCiRunsSteps(q: Q, itemIds: string[]) {
  const t = q.t.itemCiRun;
  return yield* q.all(
    q.orm
      .select()
      .from(t)
      .where(inArray(t.itemId, itemIds))
      .orderBy(desc(t.updatedAt), desc(t.runId)),
  );
}
