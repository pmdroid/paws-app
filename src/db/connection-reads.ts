import { and, eq, inArray } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Q } from "./db";
import type { runConnectionRead } from "./schema-pg";

export type RunConnectionReadRow = typeof runConnectionRead.$inferSelect;

export function* recordConnectionReadsSteps(q: Q, rows: readonly RunConnectionReadRow[]) {
  if (!rows.length) return;
  yield* q.exec(
    q.orm
      .insert(q.t.runConnectionRead)
      .values([...rows])
      .onConflictDoNothing(),
  );
}

export function* carryConnectionReadsSteps(
  q: Q,
  fromRunId: string,
  toRunId: string,
  toItemId?: string,
) {
  const carried = yield* q.all(
    q.orm.select().from(q.t.runConnectionRead).where(eq(q.t.runConnectionRead.runId, fromRunId)),
  );
  yield* recordConnectionReadsSteps(
    q,
    carried.map((row) => ({ ...row, runId: toRunId, ...(toItemId ? { itemId: toItemId } : {}) })),
  );
}

export function* connectionReadsSteps(q: Q, itemId: string, runIds: readonly string[]) {
  const { runConnectionRead: read } = q.t;
  if (!runIds.length) return [];
  return yield* q.all(
    q.orm
      .select()
      .from(read)
      .where(and(eq(read.itemId, itemId), inArray(read.runId, [...runIds])))
      .orderBy(read.createdAt, read.grantId),
  );
}

export function* blockerReadRunsSteps(q: Q, blockedItemId?: string) {
  const { runConnectionRead: read, taskBlock, workItem } = q.t;
  const blocked = alias(workItem, "blocked");
  return yield* q.all(
    q.orm
      .selectDistinct({ itemId: read.itemId, runId: read.runId })
      .from(read)
      .innerJoin(workItem, and(eq(workItem.id, read.itemId), eq(workItem.currentRunId, read.runId)))
      .innerJoin(taskBlock, eq(taskBlock.blockerLinearIssueId, workItem.linearIssueId))
      .innerJoin(
        blocked,
        and(
          eq(blocked.linearIssueId, taskBlock.blockedLinearIssueId),
          eq(blocked.delegationId, workItem.delegationId),
          blockedItemId === undefined ? eq(blocked.state, "queued") : eq(blocked.id, blockedItemId),
        ),
      )
      .where(inArray(workItem.state, ["merged", "completed"])),
  );
}
