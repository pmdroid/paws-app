import { and, desc, eq, exists, inArray, lt, lte, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type Db, type Q, type Steps } from "./db";
import { jsonField } from "./json-text";

export function* syncCursorSteps(q: Q, name: string): Steps<number | null> {
  const c = q.t.syncCursor;
  const row = yield* q.one(q.orm.select({ cursorMs: c.cursorMs }).from(c).where(eq(c.name, name)));
  return row?.cursorMs ?? null;
}

export function* syncCursorNamesSteps(q: Q, prefix: string) {
  const c = q.t.syncCursor;
  const rows = yield* q.all(
    q.orm
      .select({ name: c.name })
      .from(c)
      .where(sql`starts_with(${c.name}, ${prefix})`)
      .orderBy(desc(c.cursorMs)),
  );
  return rows.map((row) => row.name);
}

export async function syncCursor(store: Db, name: string): Promise<number | null> {
  return store.run((q) => syncCursorSteps(q, name));
}

export function* setSyncCursorSteps(q: Q, name: string, cursorMs: number) {
  const c = q.t.syncCursor;
  yield* q.exec(
    q.orm
      .insert(c)
      .values({ name, cursorMs })
      .onConflictDoUpdate({ target: c.name, set: { cursorMs } }),
  );
}

export async function setSyncCursor(store: Db, name: string, cursorMs: number): Promise<void> {
  return store.run((q) => setSyncCursorSteps(q, name, cursorMs));
}

export function* clearSyncCursorSteps(q: Q, name: string, through?: number) {
  const cursor = q.t.syncCursor;
  const cutoff = through === undefined ? undefined : lte(cursor.cursorMs, through);
  yield* q.exec(q.orm.delete(cursor).where(and(eq(cursor.name, name), cutoff)));
}

export function* pruneHandledInboxEventsSteps(q: Q, cutoff: number, limit: number): Steps<number> {
  const e = q.t.inboxEvent;
  const newer = alias(e, "newer");
  const prunable = q.orm
    .select({ dedupeKey: e.dedupeKey })
    .from(e)
    .where(
      and(
        eq(e.handled, 1),
        eq(e.action, "other"),
        lt(e.receivedAt, cutoff),
        or(
          sql`COALESCE(${jsonField(e.payload, "type")}, '') <> 'Issue'`,
          exists(
            q.orm
              .select({ one: sql`1` })
              .from(newer)
              .where(
                and(
                  eq(jsonField(newer.payload, "type"), "Issue"),
                  eq(jsonField(newer.payload, "data", "id"), jsonField(e.payload, "data", "id")),
                  eq(
                    jsonField(newer.payload, "organizationId"),
                    jsonField(e.payload, "organizationId"),
                  ),
                  sql`(${newer.updatedAtMs}, ${newer.receivedAt}) > (${e.updatedAtMs}, ${e.receivedAt})`,
                ),
              ),
          ),
        ),
      ),
    )
    .limit(limit);
  const deleted = yield* q.all(
    q.orm.delete(e).where(inArray(e.dedupeKey, prunable)).returning({ dedupeKey: e.dedupeKey }),
  );
  return deleted.length;
}
