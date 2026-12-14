import { and, asc, desc, eq, exists, gt, inArray, isNull, lte, not, or, sql } from "drizzle-orm";
import { TERMINAL_WORK_ITEM_STATES } from "../core";
import { type Q, type Steps } from "./db";
import type { runBundle } from "./schema-pg/run-bundles";

export type RunBundleRow = typeof runBundle.$inferSelect;
export type RunBundleAddress = Pick<RunBundleRow, "runId" | "generation" | "kind" | "sequence">;
type RunBundleInsert = typeof runBundle.$inferInsert;

export function* runBundleSteps(q: Q, where: { id: string } | RunBundleAddress, lock = false) {
  const b = q.t.runBundle;
  const match =
    "id" in where
      ? eq(b.id, where.id)
      : and(
          ...[eq(b.runId, where.runId), eq(b.generation, where.generation)],
          ...[eq(b.kind, where.kind), eq(b.sequence, where.sequence)],
        );
  const query = q.orm.select().from(b).where(match);
  return (yield* q.one(lock ? query.for("update") : query)) ?? null;
}

/**
 * The item's latest ready bundle of a kind, optionally in one generation. Ordered by generation,
 * then sequence: the order the runner sealed them in, which readyAt does not follow across retries.
 */
export function* latestReadyRunBundleSteps(
  q: Q,
  where: {
    itemId: string;
    kind: RunBundleRow["kind"];
    generation?: number;
    candidateSha?: string;
  },
) {
  const b = q.t.runBundle;
  const match = and(
    ...[eq(b.itemId, where.itemId), eq(b.kind, where.kind), eq(b.status, "ready")],
    where.generation === undefined ? undefined : eq(b.generation, where.generation),
    where.candidateSha === undefined ? undefined : eq(b.candidateSha, where.candidateSha),
  );
  const query = q.orm.select().from(b).where(match);
  return (yield* q.one(query.orderBy(desc(b.generation), desc(b.sequence)).limit(1))) ?? null;
}

export function* insertRunBundleSteps(q: Q, row: RunBundleInsert): Steps<void> {
  yield* q.exec(q.orm.insert(q.t.runBundle).values(row).onConflictDoNothing());
}

export function* updateRunBundleSteps(q: Q, id: string, set: Partial<RunBundleInsert>) {
  yield* q.exec(q.orm.update(q.t.runBundle).set(set).where(eq(q.t.runBundle.id, id)));
}

/**
 * Discards uploads whose run authority ended, and ready bundles of items that reached a terminal
 * state. A failed item keeps its bundles, since it can be restarted. Returns how many it discarded.
 */
export function* discardStaleRunBundlesSteps(q: Q, at: number) {
  const { runBundle: b, runnerWork: w, workItem: i } = q.t;
  const one = { one: sql`1` };
  const live = and(eq(w.runId, b.runId), eq(w.generation, b.generation), isNull(w.endedAt));
  const terminal = and(eq(i.id, b.itemId), inArray(i.state, [...TERMINAL_WORK_ITEM_STATES]));
  const discarded = yield* q.all(
    q.orm
      .update(b)
      .set({ status: "discarded", reservedAt: at })
      .where(
        or(
          and(eq(b.status, "uploading"), not(exists(q.orm.select(one).from(w).where(live)))),
          and(eq(b.status, "ready"), exists(q.orm.select(one).from(i).where(terminal))),
        ),
      )
      .returning({ id: b.id }),
  );
  return discarded.length;
}

/**
 * Discarded bundles with no reservation or discard since `reservedBefore`, so a chunk write that
 * may still land keeps its objects. In id order after `after`.
 */
export function* reclaimableRunBundlesSteps(q: Q, reservedBefore: number, after: string) {
  const b = q.t.runBundle;
  const reclaimable = and(eq(b.status, "discarded"), lte(b.reservedAt, reservedBefore));
  const query = q.orm
    .select()
    .from(b)
    .where(and(reclaimable, gt(b.id, after)));
  return yield* q.all(query.orderBy(asc(b.id)).limit(64));
}

export function* deleteRunBundleSteps(q: Q, id: string): Steps<void> {
  yield* q.exec(q.orm.delete(q.t.runBundle).where(eq(q.t.runBundle.id, id)));
}
