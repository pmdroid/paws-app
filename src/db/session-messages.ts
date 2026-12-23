import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { ulid } from "../core";
import type { Db, Q, Steps } from "./db";
import type { sessionMessage } from "./schema-pg/session-messages";

type SessionMessageState = "pending" | "delivering" | "delivered" | "refused";

export type StoredSessionMessage = {
  id: string;
  itemId: string;
  sessionId: string;
  workspaceId: string;
  userId: string;
  body: string;
  requestKey: string;
  sequence: number;
  state: SessionMessageState;
  reason: string | null;
  createdAt: number;
  updatedAt: number;
};

type SessionMessageRow = typeof sessionMessage.$inferSelect;

function mapSessionMessage(row: SessionMessageRow): StoredSessionMessage {
  return {
    id: row.id,
    itemId: row.itemId,
    sessionId: row.sessionId,
    workspaceId: row.workspaceId,
    userId: row.userId,
    body: row.body,
    requestKey: row.requestKey,
    sequence: row.sequence,
    state: row.state as SessionMessageState,
    reason: row.reason,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Serializes a new message's sequence with the other messages for the same work item. */
function* lockSessionMessageItemSteps(q: Q, itemId: string): Steps<void> {
  yield* q.exec(
    q.orm
      .select({
        lock: sql`pg_advisory_xact_lock(hashtextextended(${`session-message:${itemId}`}, 0))`,
      })
      .from(sql`(SELECT 1) AS lock_scope`),
  );
}

export function* getSessionMessageByKeySteps(
  q: Q,
  requestKey: string,
  lock = false,
): Steps<StoredSessionMessage | null> {
  const query = q.orm
    .select()
    .from(q.t.sessionMessage)
    .where(eq(q.t.sessionMessage.requestKey, requestKey));
  const row = yield* q.one(lock ? query.for("update") : query);
  return row === undefined ? null : mapSessionMessage(row);
}

export async function getSessionMessageByKey(
  store: Db,
  requestKey: string,
): Promise<StoredSessionMessage | null> {
  return store.run((q) => getSessionMessageByKeySteps(q, requestKey));
}

function* insertSessionMessageOnceSteps(
  q: Q,
  input: {
    itemId: string;
    sessionId: string;
    workspaceId: string;
    userId: string;
    body: string;
    requestKey: string;
    now: number;
  },
): Steps<{ message: StoredSessionMessage; inserted: boolean }> {
  yield* lockSessionMessageItemSteps(q, input.itemId);
  const existing = yield* getSessionMessageByKeySteps(q, input.requestKey);
  if (existing !== null) return { message: existing, inserted: false };
  const { sessionMessage } = q.t;
  const next = yield* q.one(
    q.orm
      .select({
        sequence: sql<number>`COALESCE(MAX(${sessionMessage.sequence}), 0) + 1`.mapWith(Number),
      })
      .from(sessionMessage)
      .where(eq(sessionMessage.itemId, input.itemId)),
  );
  const id = ulid(input.now);
  yield* q.exec(
    q.orm.insert(sessionMessage).values({
      id,
      itemId: input.itemId,
      sessionId: input.sessionId,
      workspaceId: input.workspaceId,
      userId: input.userId,
      body: input.body,
      requestKey: input.requestKey,
      sequence: next!.sequence,
      state: "pending",
      createdAt: input.now,
      updatedAt: input.now,
    }),
  );
  return {
    message: {
      id,
      itemId: input.itemId,
      sessionId: input.sessionId,
      workspaceId: input.workspaceId,
      userId: input.userId,
      body: input.body,
      requestKey: input.requestKey,
      sequence: next!.sequence,
      state: "pending",
      reason: null,
      createdAt: input.now,
      updatedAt: input.now,
    },
    inserted: true,
  };
}

export async function insertSessionMessageOnce(
  store: Db,
  input: Parameters<typeof insertSessionMessageOnceSteps>[1],
): Promise<{ message: StoredSessionMessage; inserted: boolean }> {
  return store.transaction((q) => insertSessionMessageOnceSteps(q, input));
}

/** The oldest message for the item that has not settled, or is still being delivered by another claim. */
export function* nextSessionMessageSteps(q: Q, itemId: string): Steps<StoredSessionMessage | null> {
  const { sessionMessage } = q.t;
  const row = yield* q.one(
    q.orm
      .select()
      .from(sessionMessage)
      .where(
        and(
          eq(sessionMessage.itemId, itemId),
          inArray(sessionMessage.state, ["pending", "delivering"]),
        ),
      )
      .orderBy(asc(sessionMessage.sequence))
      .limit(1),
  );
  return row === undefined ? null : mapSessionMessage(row);
}

export function* claimSessionMessageSteps(
  q: Q,
  id: string,
  now: number,
  staleBefore: number,
): Steps<boolean> {
  const { sessionMessage } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(sessionMessage)
      .set({ state: "delivering", updatedAt: now })
      .where(
        and(
          eq(sessionMessage.id, id),
          inArray(sessionMessage.state, ["pending", "delivering"]),
          // A delivering claim older than the stale lease may be recovered after a worker died.
          sql`(${sessionMessage.state} = 'pending' OR ${sessionMessage.updatedAt} <= ${staleBefore})`,
        ),
      )
      .returning({ id: sessionMessage.id }),
  );
  return rows.length > 0;
}

export function* releaseSessionMessageSteps(
  q: Q,
  id: string,
  claimAt: number,
  now: number,
): Steps<void> {
  yield* q.exec(
    q.orm
      .update(q.t.sessionMessage)
      .set({ state: "pending", updatedAt: now })
      .where(
        and(
          eq(q.t.sessionMessage.id, id),
          eq(q.t.sessionMessage.state, "delivering"),
          eq(q.t.sessionMessage.updatedAt, claimAt),
        ),
      ),
  );
}

export function* finishSessionMessageSteps(
  q: Q,
  id: string,
  state: "delivered" | "refused",
  reason: string | null,
  now: number,
  claimAt?: number,
): Steps<boolean> {
  const { sessionMessage } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(sessionMessage)
      .set({ state, reason, updatedAt: now })
      .where(
        and(
          eq(sessionMessage.id, id),
          claimAt === undefined
            ? eq(sessionMessage.state, "pending")
            : and(eq(sessionMessage.state, "delivering"), eq(sessionMessage.updatedAt, claimAt)),
        ),
      )
      .returning({ id: sessionMessage.id }),
  );
  return rows.length > 0;
}

export async function finishSessionMessage(
  store: Db,
  id: string,
  state: "delivered" | "refused",
  reason: string | null,
  now: number,
  claimAt?: number,
): Promise<boolean> {
  return store.transaction((q) => finishSessionMessageSteps(q, id, state, reason, now, claimAt));
}

/** Work items with at least one message waiting for an agent. */
function* pendingSessionMessageItemIdsSteps(q: Q): Steps<string[]> {
  const { sessionMessage } = q.t;
  const rows = yield* q.all(
    q.orm
      .selectDistinct({ itemId: sessionMessage.itemId })
      .from(sessionMessage)
      .where(inArray(sessionMessage.state, ["pending", "delivering"]))
      .orderBy(asc(sessionMessage.itemId)),
  );
  return rows.map((row) => row.itemId);
}

export async function pendingSessionMessageItemIds(store: Db): Promise<string[]> {
  return store.run((q) => pendingSessionMessageItemIdsSteps(q));
}
