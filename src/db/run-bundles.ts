import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNull,
  lt,
  lte,
  ne,
  not,
  or,
  sql,
  sum,
} from "drizzle-orm";
import { TERMINAL_WORK_ITEM_STATES } from "../core";
import { type Q, type Steps } from "./db";
import type { runBundle } from "./schema-pg/run-bundles";

export type RunBundleRow = typeof runBundle.$inferSelect;
export type RunBundleAddress = Pick<RunBundleRow, "runId" | "generation" | "kind" | "sequence">;

export function* runBundleSteps(
  q: Q,
  where: { id: string } | RunBundleAddress,
  lock = false,
): Steps<RunBundleRow | null> {
  const b = q.t.runBundle;
  const query = q.orm
    .select()
    .from(b)
    .where(
      "id" in where
        ? eq(b.id, where.id)
        : and(
            eq(b.runId, where.runId),
            eq(b.generation, where.generation),
            eq(b.kind, where.kind),
            eq(b.sequence, where.sequence),
          ),
    );
  return (yield* q.one(lock ? query.for("update") : query)) ?? null;
}

export function* latestReadyRunBundleSteps(
  q: Q,
  itemId: string,
  kind: RunBundleRow["kind"],
): Steps<RunBundleRow | null> {
  const b = q.t.runBundle;
  const query = q.orm
    .select()
    .from(b)
    .where(and(eq(b.itemId, itemId), eq(b.kind, kind), eq(b.status, "ready")))
    .orderBy(desc(b.readyAt), desc(b.id))
    .limit(1);
  return (yield* q.one(query)) ?? null;
}

/**
 * Locks the run, so bundle uploads and finishes of one run take their limits in turn, and returns
 * how many of its bundles are live and how many bytes they reserve.
 */
export function* lockRunBundleUsageSteps(
  q: Q,
  runId: string,
): Steps<{ bundles: number; bytes: number }> {
  const { run: r, runBundle: b } = q.t;
  yield* q.one(q.orm.select({ id: r.id }).from(r).where(eq(r.id, runId)).for("no key update"));
  const usage = yield* q.one(
    q.orm
      .select({ bundles: count(), bytes: sum(b.sizeBytes) })
      .from(b)
      .where(and(eq(b.runId, runId), ne(b.status, "discarded"))),
  );
  return { bundles: Number(usage?.bundles ?? 0), bytes: Number(usage?.bytes ?? 0) };
}

/**
 * Discards the run's ready bundles of `keep`'s kind that are older than `keep`: only the last
 * confirmed candidate and checkpoint are kept.
 */
export function* discardSupersededRunBundlesSteps(
  q: Q,
  keep: Pick<RunBundleRow, "id" | "runId" | "kind"> & { readyAt: number },
): Steps<void> {
  const b = q.t.runBundle;
  yield* q.exec(
    q.orm
      .update(b)
      .set({ status: "discarded" })
      .where(
        and(
          eq(b.runId, keep.runId),
          eq(b.kind, keep.kind),
          eq(b.status, "ready"),
          ne(b.id, keep.id),
          or(lt(b.readyAt, keep.readyAt), and(eq(b.readyAt, keep.readyAt), lt(b.id, keep.id))),
        ),
      ),
  );
}

export function* insertRunBundleSteps(q: Q, row: typeof runBundle.$inferInsert): Steps<void> {
  yield* q.exec(q.orm.insert(q.t.runBundle).values(row).onConflictDoNothing());
}

export function* updateRunBundleSteps(
  q: Q,
  id: string,
  set: Partial<typeof runBundle.$inferInsert>,
): Steps<void> {
  yield* q.exec(q.orm.update(q.t.runBundle).set(set).where(eq(q.t.runBundle.id, id)));
}

/**
 * Discards uploads whose run authority ended or that sat unfinished past `partialBefore`, and
 * ready bundles of items that reached a terminal state. A failed item keeps its bundles, since it
 * can be restarted. Returns how many bundles it discarded.
 */
export function* discardStaleRunBundlesSteps(q: Q, partialBefore: number): Steps<number> {
  const { runBundle: b, runnerWork: w, workItem: i } = q.t;
  const liveWork = q.orm
    .select({ one: sql`1` })
    .from(w)
    .where(and(eq(w.runId, b.runId), eq(w.generation, b.generation), isNull(w.endedAt)));
  const finishedItem = q.orm
    .select({ one: sql`1` })
    .from(i)
    .where(and(eq(i.id, b.itemId), inArray(i.state, [...TERMINAL_WORK_ITEM_STATES])));
  const discarded = yield* q.all(
    q.orm
      .update(b)
      .set({ status: "discarded" })
      .where(
        or(
          and(
            eq(b.status, "uploading"),
            or(lte(b.createdAt, partialBefore), not(exists(liveWork))),
          ),
          and(eq(b.status, "ready"), exists(finishedItem)),
        ),
      )
      .returning({ id: b.id }),
  );
  return discarded.length;
}

/**
 * Discarded bundles with no chunk write in flight, or whose last write can no longer land, in id
 * order after `after`.
 */
export function* reclaimableRunBundlesSteps(
  q: Q,
  reservedBefore: number,
  limit: number,
  after = "",
): Steps<RunBundleRow[]> {
  const b = q.t.runBundle;
  return yield* q.all(
    q.orm
      .select()
      .from(b)
      .where(
        and(
          eq(b.status, "discarded"),
          gt(b.id, after),
          or(eq(b.storedBytes, b.sizeBytes), lte(b.reservedAt, reservedBefore)),
        ),
      )
      .orderBy(asc(b.id))
      .limit(limit),
  );
}

export function* deleteRunBundleSteps(q: Q, id: string): Steps<void> {
  yield* q.exec(q.orm.delete(q.t.runBundle).where(eq(q.t.runBundle.id, id)));
}
