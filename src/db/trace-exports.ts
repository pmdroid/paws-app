import { OVER } from "../core";
import { isAtSql, workAt } from "./work-at";
import { itemKeySql } from "./item-key";
import { and, asc, eq, gte, isNotNull, isNull, lt, max, or } from "drizzle-orm";
import { type Q } from "./db";

/* Invariant: Failed work may go on later. Its trace is sent again then. */
const FINAL = [...OVER, "retry"] as const;

export function* itemsToTraceSteps(q: Q, query: { since: number; limit: number }) {
  const { workItem: w, workItemEvent: e, traceExport: x } = q.t;
  const endedAt = max(e.at).mapWith(Number);
  return yield* q.all(
    q.orm
      .select({
        id: w.id,
        identifier: itemKeySql(w),
        state: w.state,
        at: workAt(q, w),
        createdAt: w.createdAt,
        endedAt,
      })
      .from(w)
      .innerJoin(e, eq(e.itemId, w.id))
      .leftJoin(x, eq(x.itemId, w.id))
      .where(isAtSql(q, w, ...FINAL))
      .groupBy(w.id, x.endedAt)
      .having(and(gte(endedAt, query.since), or(isNull(x.endedAt), lt(x.endedAt, endedAt))))
      .orderBy(asc(endedAt), asc(w.id))
      .limit(query.limit),
  );
}

export function* itemTraceRowsSteps(q: Q, itemId: string) {
  const { workItemEvent: e, run, closeoutStep: s, closeoutProgress: p } = q.t;
  const events = yield* q.all(
    q.orm
      .select({
        at: e.at,
        event: e.event,
        fromState: e.fromState,
        fromStep: e.fromStep,
        toState: e.toState,
        toStep: e.toStep,
      })
      .from(e)
      .where(eq(e.itemId, itemId))
      .orderBy(asc(e.version)),
  );
  const runs = yield* q.all(
    q.orm
      .select({ id: run.id, startedAt: run.createdAt, endedAt: run.updatedAt })
      .from(run)
      .where(eq(run.itemId, itemId))
      .orderBy(asc(run.createdAt), asc(run.id)),
  );
  const checks = yield* q.all(
    q.orm
      .select({ checkId: s.stepId, startedAt: s.startedAt, endedAt: s.finishedAt })
      .from(s)
      .innerJoin(p, eq(p.id, s.progressId))
      .where(and(eq(p.itemId, itemId), isNotNull(s.startedAt), isNotNull(s.finishedAt)))
      .orderBy(asc(s.startedAt)),
  );
  return {
    events,
    runs,
    checks: checks.map((row) => ({ ...row, startedAt: row.startedAt!, endedAt: row.endedAt! })),
  };
}

export function* markTraceExportedSteps(
  q: Q,
  row: { itemId: string; endedAt: number; exportedAt: number },
) {
  const { traceExport: x } = q.t;
  yield* q.exec(
    q.orm
      .insert(x)
      .values(row)
      .onConflictDoUpdate({
        target: x.itemId,
        set: { endedAt: row.endedAt, exportedAt: row.exportedAt },
      }),
  );
}
