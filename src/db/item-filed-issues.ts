import { and, asc, eq } from "drizzle-orm";
import type { Q, Steps } from "./db";
import type { itemFiledIssue } from "./schema-pg";

/**
 * Follow-up work filed from a work item. `sourceKind` is {@link ITEM_DEPENDENCY} (`item`) for a
 * work item in Paws, with its id as `sourceRef`, or a source such as `linear`, with its issue id.
 */
export type ItemFiledIssue = typeof itemFiledIssue.$inferSelect;

export function* recordItemFiledIssueSteps(q: Q, row: ItemFiledIssue): Steps<void> {
  yield* q.exec(q.orm.insert(q.t.itemFiledIssue).values(row).onConflictDoNothing());
}

export function* itemFiledIssuesSteps(q: Q, itemId: string): Steps<ItemFiledIssue[]> {
  const table = q.t.itemFiledIssue;
  return yield* q.all(
    q.orm
      .select()
      .from(table)
      .where(eq(table.itemId, itemId))
      .orderBy(asc(table.filedAt), asc(table.identifier)),
  );
}

/** The records of every work item that filed the follow-up `sourceRef` in `sourceKind`. */
export function* filedIssueOriginsSteps(
  q: Q,
  sourceKind: string,
  sourceRef: string,
): Steps<ItemFiledIssue[]> {
  const table = q.t.itemFiledIssue;
  return yield* q.all(
    q.orm
      .select()
      .from(table)
      .where(and(eq(table.sourceKind, sourceKind), eq(table.sourceRef, sourceRef)))
      .orderBy(asc(table.filedAt), asc(table.itemId)),
  );
}
