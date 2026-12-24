import { and, desc, eq, inArray, isNull, or } from "drizzle-orm";
import type { Db, Q, Steps } from "./db";
import { auditWorkspaceAccessSteps } from "./workspace";
import { interimResponseSteps } from "./session-done";
import { emitSessionMirrorEventSteps } from "./session-mirror";
import { readSettingSectionsSteps } from "./settings";

export const SESSION_ACTIVITY_KINDS = ["thought", "action", "response", "error"] as const;
export type SessionActivityKind = (typeof SESSION_ACTIVITY_KINDS)[number];

export const isSessionActivityKind = (kind: unknown): kind is SessionActivityKind =>
  (SESSION_ACTIVITY_KINDS as readonly unknown[]).includes(kind);

export type SessionActivityEntry = {
  id: number;
  sessionId: string;
  itemId: string | null;
  kind: SessionActivityKind;
  body: string;
  /** What recorded it: an outbox row, a person's action from Paws, and so on. */
  sourceKey: string;
  createdAt: number;
};

/** Records one entry of the Paws session. A second entry with the same source key is ignored. */
export function* recordSessionActivitySteps(
  q: Q,
  entry: {
    sessionId: string;
    itemId: string | null;
    kind: SessionActivityKind;
    body: string;
    sourceKey: string;
    now: number;
  },
): Steps<void> {
  if (entry.body.trim() === "") return;
  yield* q.exec(
    q.orm
      .insert(q.t.sessionActivity)
      .values({
        sessionId: entry.sessionId,
        itemId: entry.itemId,
        kind: entry.kind,
        body: entry.body,
        sourceKey: entry.sourceKey,
        createdAt: entry.now,
      })
      .onConflictDoNothing(),
  );
  // The source plugin's mirror gets the same entry. A replay keeps the event id, so it goes once.
  if (entry.itemId !== null) {
    const interim =
      entry.kind === "response" && (yield* interimResponseSteps(q, entry.itemId, entry.sourceKey));
    yield* emitSessionMirrorEventSteps(q, {
      itemId: entry.itemId,
      kind: entry.kind,
      eventId: `activity:${entry.sourceKey}`,
      payload: { body: entry.body, ...(interim ? { interim } : {}) },
      now: entry.now,
    });
  }
}

/** The most entries one read of a session returns: the newest ones. */
export const SESSION_ACTIVITY_LIMIT = 500;

/**
 * The entries of an item's session, oldest first: those that name the item, and those posted to
 * its session without naming an item. Only the newest `SESSION_ACTIVITY_LIMIT` are returned.
 */
export function* sessionActivitySteps(
  q: Q,
  input: { itemId: string; sessionIds: readonly string[] },
): Steps<SessionActivityEntry[]> {
  const { sessionActivity } = q.t;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(sessionActivity)
      .where(
        input.sessionIds.length === 0
          ? eq(sessionActivity.itemId, input.itemId)
          : or(
              eq(sessionActivity.itemId, input.itemId),
              and(
                inArray(sessionActivity.sessionId, [...input.sessionIds]),
                isNull(sessionActivity.itemId),
              ),
            ),
      )
      .orderBy(desc(sessionActivity.createdAt), desc(sessionActivity.id))
      .limit(SESSION_ACTIVITY_LIMIT),
  );
  return rows
    .toReversed()
    .flatMap((row) => (isSessionActivityKind(row.kind) ? [{ ...row, kind: row.kind }] : []));
}

/**
 * Whether questions are mirrored to the Linear agent session: the `mirror_questions` field of the
 * saved `linear_session` settings. On unless an admin turned it off.
 */
export function* linearQuestionMirrorSteps(q: Q): Steps<boolean> {
  const section = (yield* readSettingSectionsSteps(q, ["linear_session"]))["linear_session"];
  return !(
    typeof section === "object" &&
    section !== null &&
    (section as Record<string, unknown>)["mirror_questions"] === false
  );
}

/** The source key of a person's action on the session timeline. */
const SESSION_ACTION_KEY = "paws-action:";

type SessionAction = {
  item: { id: string; sessionId: string; key: string };
  workspaceId: string;
  userId: string;
  /** The Audit history action, such as `session.message`. */
  action: string;
  /** The timeline line, which names the person. */
  body: string;
  /** Unique for this action, so a replay records it once. */
  key: string;
  now: number;
};

/**
 * Records a person's action on the Paws session timeline with who did it, and its Audit history
 * row, in one transaction.
 */
export function* recordSessionActionSteps(q: Q, input: SessionAction): Steps<void> {
  yield* recordSessionActivitySteps(q, {
    sessionId: input.item.sessionId,
    itemId: input.item.id,
    kind: "action",
    body: input.body,
    sourceKey: `${SESSION_ACTION_KEY}${input.key}`,
    now: input.now,
  });
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId: input.workspaceId,
    userId: input.userId,
    action: input.action,
    subject: `${input.item.key} ${input.key}`,
    now: input.now,
  });
}

export async function recordSessionAction(store: Db, input: SessionAction): Promise<void> {
  await store.transaction((q) => recordSessionActionSteps(q, input));
}
