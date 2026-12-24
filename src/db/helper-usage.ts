import { and, eq, gte, sql } from "drizzle-orm";
import type { Q } from "./db";

export function* helperBudgetSteps(q: Q, id: string) {
  const { workspace: w, helperUsage: u } = q.t;
  // Invariant: Serialize admissions and configuration changes across workers, never network calls.
  if (!(yield* q.one(q.orm.select({ id: w.id }).from(w).where(eq(w.id, id)).for("update"))))
    throw new Error("Unknown workspace");
  const now = Date.now(),
    date = new Date(now);
  const month = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  return (yield* q.one(
    q.orm
      .select({
        used: sql<number>`coalesce(sum(${u.tokens}) filter (where ${u.startedAt} >= ${month}),0)`.mapWith(
          Number,
        ),
        busy: sql<number>`count(*) filter (where ${u.activeUntil} > ${now})`.mapWith(Number),
      })
      .from(u)
      .where(and(eq(u.workspaceId, id), gte(u.startedAt, month - 60000))),
  ))!;
}

export function* startHelperSteps(
  q: Q,
  call: Omit<typeof q.t.helperUsage.$inferInsert, "startedAt" | "activeUntil">,
) {
  const startedAt = Date.now();
  yield* q.exec(
    q.orm.insert(q.t.helperUsage).values({ ...call, startedAt, activeUntil: startedAt + 60000 }),
  );
}
export function* finishHelperSteps(q: Q, id: string, tokens: number) {
  const u = q.t.helperUsage;
  yield* q.exec(q.orm.update(u).set({ activeUntil: null, tokens }).where(eq(u.id, id)));
}
