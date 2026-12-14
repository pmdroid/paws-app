import { and, eq, inArray } from "drizzle-orm";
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

export function* carryConnectionReadsSteps(q: Q, fromRunId: string, toRunId: string) {
  const carried = yield* q.all(
    q.orm.select().from(q.t.runConnectionRead).where(eq(q.t.runConnectionRead.runId, fromRunId)),
  );
  yield* recordConnectionReadsSteps(
    q,
    carried.map((row) => ({ ...row, runId: toRunId })),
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
