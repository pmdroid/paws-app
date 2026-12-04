import { and, desc, eq, inArray, notInArray, sql } from "drizzle-orm";
import { TERMINAL_WORK_ITEM_STATES } from "../core";
import type { Q } from "./db";
import type { itemCiRun } from "./schema-pg";

export type CiRun = typeof itemCiRun.$inferSelect;
export type CiFailedJob = { name: string; tests: { name: string; location: string | null }[] };

export function* ciRunItemsSteps(q: Q, owner: string, repo: string) {
  const { workItem: item, workItemRepository: binding, itemContinuation } = q.t;
  return yield* q.all(
    q.orm
      .select({
        id: item.id,
        linearIssueId: item.linearIssueId,
        linearIdentifier: item.linearIdentifier,
        taskKey: item.taskKey,
        continuesBranch: itemContinuation.branch,
      })
      .from(item)
      .innerJoin(binding, eq(item.id, binding.itemId))
      .leftJoin(itemContinuation, eq(item.id, itemContinuation.itemId))
      .orderBy(item.id)
      .where(
        and(
          sql`lower(${binding.owner}) = lower(${owner})`,
          sql`lower(${binding.repo}) = lower(${repo})`,
          notInArray(item.state, [...TERMINAL_WORK_ITEM_STATES, "failed"]),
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
          AND ${t.completedAt} IS NULL
          AND (excluded.completed_at IS NOT NULL OR ${t.updatedAt} < excluded.updated_at))`,
      })
      .returning({ itemId: t.itemId }),
  );
}

export function* finishCiRunSteps(q: Q, run: Omit<CiRun, "itemId">, ids: string[]) {
  const t = q.t.itemCiRun;
  const sameAttempt = and(eq(t.runId, run.runId), eq(t.attempt, run.attempt));
  const sameHead = and(eq(t.head, run.head), eq(t.kind, run.kind));
  yield* q.exec(
    q.orm
      .update(t)
      .set({ failedJobs: run.failedJobs })
      .where(and(inArray(t.itemId, ids), sameAttempt, sameHead)),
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
