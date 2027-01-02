import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { SessionPlanStep } from "../core";
import { type Q, type Steps } from "./db";

export function* sessionFenceGenerationSteps(q: Q, sessionId: string): Steps<number> {
  const f = q.t.outboxSessionFence;
  const row = yield* q.one(
    q.orm
      .select({ generation: f.generation })
      .from(f)
      .where(and(eq(f.target, "linear"), eq(f.orderingKey, sessionId))),
  );
  return row?.generation ?? 0;
}

export type SavedSessionProgress = {
  agentSteps?: readonly SessionPlanStep[];
  phase?: string;
};

export function* saveSessionProgressSteps(
  q: Q,
  owner: { sessionId: string; generation: number; identifier: string },
  progress: SavedSessionProgress,
): Steps<void> {
  const t = q.t.sessionProgress;
  yield* q.exec(
    q.orm
      .insert(t)
      .values({ ...owner, progress })
      .onConflictDoUpdate({
        target: [t.sessionId, t.generation, t.identifier],
        set: { progress },
      }),
  );
}

/* Invariant: The lock is held until the transaction ends, so nobody saves over a plan that this one read. Without a generation it is the newest one. A stop starts a new generation and ends the plan of the one before. */
export function* sessionProgressRowSteps(
  q: Q,
  owner: { sessionId: string; generation?: number; identifier: string },
): Steps<SavedSessionProgress | undefined> {
  const t = q.t.sessionProgress;
  const key = `session-progress:${owner.sessionId}:${owner.identifier}`;
  const lock = sql`pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  yield* q.exec(q.orm.select({ lock }).from(sql`(SELECT 1) AS lock_scope`));
  const row = yield* q.one(
    q.orm
      .select({ progress: t.progress })
      .from(t)
      .where(
        and(
          eq(t.sessionId, owner.sessionId),
          eq(t.identifier, owner.identifier),
          owner.generation === undefined ? undefined : eq(t.generation, owner.generation),
        ),
      )
      .orderBy(desc(t.generation))
      .limit(1),
  );
  return row?.progress as SavedSessionProgress | undefined;
}

export function* sessionLinkQueuedSteps(
  q: Q,
  sessionId: string,
  generation: number,
  url: string,
): Steps<boolean> {
  const o = q.t.outbox;
  const first = sql`(${o.payload} -> 'addedExternalUrls' -> 0 ->> 'url')`;
  const row = yield* q.one(
    q.orm
      .select({ id: o.id })
      .from(o)
      .where(
        and(
          eq(o.target, "linear"),
          eq(o.op, "linear.session.links"),
          eq(o.orderingKey, sessionId),
          eq(o.deliveryGeneration, generation),
          inArray(o.status, ["pending", "sent"]),
          sql`${first} = ${url}`,
        ),
      )
      .limit(1),
  );
  return row !== undefined;
}
