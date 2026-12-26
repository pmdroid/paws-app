import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNull,
  lte,
  ne,
  not,
  or,
  sql,
} from "drizzle-orm";
import { TERMINAL_WORK_ITEM_STATES } from "../core";
import type { RunBundleKind } from "../runner-protocol";
import { type Q, type Steps } from "./db";
import type { runBundle } from "./schema-pg/run-bundles";

export type RunBundleRow = typeof runBundle.$inferSelect;
export type RunBundleAddress =
  | {
      kind: Exclude<RunBundleKind, "rebase">;
      runId: string;
      generation: number;
      sequence: number;
    }
  | { kind: "rebase"; commandId: string; sequence: number };
type RunBundleInsert = typeof runBundle.$inferInsert;

export function* runBundleSteps(q: Q, where: { id: string } | RunBundleAddress, lock = false) {
  const b = q.t.runBundle;
  const match =
    "id" in where
      ? eq(b.id, where.id)
      : and(
          ...[eq(b.kind, where.kind), eq(b.sequence, where.sequence)],
          ...(where.kind === "rebase"
            ? [eq(b.commandId, where.commandId)]
            : [eq(b.runId, where.runId), eq(b.generation, where.generation)]),
        );
  const query = q.orm.select().from(b).where(match);
  return (yield* q.one(lock ? query.for("update") : query)) ?? null;
}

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

/* Why: The item's ready bundles of these kinds in the order they arrived, with Paws's answers.
 * They say where Paws itself left the ref that these kinds are pushed to.
 */
export function* itemRunPublicationsSteps(q: Q, itemId: string, kinds: readonly RunBundleKind[]) {
  const b = q.t.runBundle;
  const { id, runId, commandId, candidateSha, publication } = b;
  return yield* q.all(
    q.orm
      .select({ id, runId, commandId, candidateSha, publication })
      .from(b)
      .where(and(eq(b.itemId, itemId), eq(b.status, "ready"), inArray(b.kind, [...kinds])))
      .orderBy(asc(b.readyAt), asc(b.id)),
  );
}

export function* insertRunBundleSteps(q: Q, row: RunBundleInsert): Steps<void> {
  yield* q.exec(q.orm.insert(q.t.runBundle).values(row).onConflictDoNothing());
}

export function* updateRunBundleSteps(q: Q, id: string, set: Partial<RunBundleInsert>) {
  yield* q.exec(q.orm.update(q.t.runBundle).set(set).where(eq(q.t.runBundle.id, id)));
}

export function* discardStaleRunBundlesSteps(q: Q, at: number) {
  const { runBundle: b, runnerWork: w, runnerRepositoryCommand: c, workItem: i } = q.t;
  const one = { one: sql`1` };
  const working = and(eq(w.runId, b.runId), eq(w.generation, b.generation), isNull(w.endedAt));
  const open = and(
    ...[eq(c.id, b.commandId), inArray(c.state, ["pending", "delivered"]), gt(c.expiresAt, at)],
  );
  const live = or(
    and(ne(b.kind, "rebase"), exists(q.orm.select(one).from(w).where(working))),
    and(eq(b.kind, "rebase"), exists(q.orm.select(one).from(c).where(open))),
  )!;
  const terminal = and(eq(i.id, b.itemId), inArray(i.state, [...TERMINAL_WORK_ITEM_STATES]));
  const discarded = yield* q.all(
    q.orm
      .update(b)
      .set({ status: "discarded", reservedAt: at })
      .where(
        or(
          and(eq(b.status, "uploading"), not(live)),
          and(eq(b.status, "ready"), exists(q.orm.select(one).from(i).where(terminal))),
        ),
      )
      .returning({ id: b.id }),
  );
  return discarded.length;
}

/* Why: Discarded bundles with no reservation or discard since `reservedBefore`, so a chunk write
 * that may still land keeps its objects. In id order after `after`.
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
