import { and, asc, eq, inArray, like, notExists, notInArray, or } from "drizzle-orm";
import type { Q, Steps } from "./db";
import type { itemFiledIssue } from "./schema-pg";
import { ITEM_DEPENDENCY } from "./task-blocks";

export type ItemFiledIssue = typeof itemFiledIssue.$inferSelect;

export const MANAGED_KINDS = ["managed-parent", "managed-blocker"] as const;

export function* recordItemFiledIssueSteps(q: Q, row: ItemFiledIssue): Steps<void> {
  yield* recordItemFiledIssuesSteps(q, [row]);
}

export function* recordItemFiledIssuesSteps(q: Q, rows: ItemFiledIssue[]): Steps<void> {
  if (rows.length)
    yield* q.exec(q.orm.insert(q.t.itemFiledIssue).values(rows).onConflictDoNothing());
}

export function* itemFiledIssuesSteps(
  q: Q,
  itemId: string,
  audience?: "source",
): Steps<ItemFiledIssue[]> {
  const { itemFiledIssue: table, workStart } = q.t;
  // Security: A source session cannot authorize disclosure of work inherited from other private teams.
  const grouped = q.orm
    .select({ id: workStart.itemId })
    .from(workStart)
    .where(
      and(
        eq(table.sourceKind, ITEM_DEPENDENCY),
        eq(workStart.itemId, table.sourceRef),
        or(
          like(workStart.idempotencyKey, "finding-group:%"),
          like(workStart.idempotencyKey, "probes:%"),
        ),
      ),
    );
  return yield* q.all(
    q.orm
      .select()
      .from(table)
      .where(
        and(
          eq(table.itemId, itemId),
          notInArray(table.sourceKind, [...MANAGED_KINDS]),
          audience === "source" ? notExists(grouped) : undefined,
        ),
      )
      .orderBy(asc(table.filedAt), asc(table.identifier)),
  );
}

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

/* Why: Work that filed this issue in a tracker, whichever tracker that is. */
export function* trackerIssueOriginsSteps(q: Q, externalId: string): Steps<ItemFiledIssue[]> {
  const table = q.t.itemFiledIssue;
  return yield* q.all(
    q.orm
      .select()
      .from(table)
      .where(
        and(
          notInArray(table.sourceKind, [ITEM_DEPENDENCY, ...MANAGED_KINDS]),
          eq(table.sourceRef, externalId),
        ),
      )
      .orderBy(asc(table.filedAt), asc(table.itemId)),
  );
}

export function* managedRelationsSteps(q: Q, itemId: string) {
  const table = q.t.itemFiledIssue;
  const rows = yield* q.all(
    q.orm
      .select({ kind: table.sourceKind, ref: table.sourceRef })
      .from(table)
      .where(and(eq(table.itemId, itemId), inArray(table.sourceKind, [...MANAGED_KINDS]))),
  );
  const parent = rows.find((row) => row.kind === "managed-parent")?.ref ?? null;
  const ref = rows.find((row) => row.kind === "managed-blocker")?.ref;
  return { parent, blockers: new Set(ref ? ref.split(",") : []) };
}
