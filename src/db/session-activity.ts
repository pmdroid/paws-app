import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { Db, Q, Steps } from "./db";
import { auditWorkspaceAccessSteps } from "./workspace";
import { interimResponseSteps } from "./session-done";
import { emitSessionMirrorEventSteps } from "./session-mirror";

export const SESSION_ACTIVITY_KINDS = ["thought", "action", "response", "error"] as const;
export type SessionActivityKind = (typeof SESSION_ACTIVITY_KINDS)[number];

export const isSessionActivityKind = (kind: unknown): kind is SessionActivityKind =>
  (SESSION_ACTIVITY_KINDS as readonly unknown[]).includes(kind);

/* Why: What a message says happened to the work. Paws decides from this, so a message can change its words and its key. */
export type MessageAbout =
  | "opened"
  | "ready"
  | "merged"
  | "closed"
  | "failed"
  | "limit"
  | "stopped";

export type MessageAuthor = "person" | "person_message" | "agent";

export type MirrorOrigin = { instance: string; eventId: string };

export type SessionMessageFacts = {
  about?: MessageAbout;
  author?: MessageAuthor;
  series?: { name: string; number: number };
  /* Invariant: The least detail at which a mirror shows the message. Without it the kind decides. */
  detail?: "quiet" | "standard" | "detailed";
  /* Why: The body links to Paws pages, which need the public address outside of Paws. */
  pawsLinks?: true;
  origin?: MirrorOrigin;
};

export type SessionActivityEntry = {
  id: number;
  sessionId: string;
  itemId: string | null;
  kind: SessionActivityKind;
  body: string;
  sourceKey: string;
  author: MessageAuthor | null;
  createdAt: number;
};

export function* recordSessionActivitySteps(
  q: Q,
  entry: {
    sessionId: string;
    itemId: string | null;
    kind: SessionActivityKind;
    body: string;
    sourceKey: string;
    now: number;
  } & SessionMessageFacts,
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
        about: entry.about ?? null,
        author: entry.author ?? null,
        series: entry.series?.name ?? null,
        seriesNumber: entry.series?.number ?? null,
        createdAt: entry.now,
      })
      .onConflictDoNothing(),
  );
  if (entry.itemId !== null) {
    const interim =
      entry.kind === "response" && (yield* interimResponseSteps(q, entry.itemId, entry.about));
    const detail =
      entry.detail ??
      (entry.author === "agent" && entry.kind === "thought" ? "detailed" : undefined);
    yield* emitSessionMirrorEventSteps(q, {
      itemId: entry.itemId,
      kind: entry.kind,
      eventId: `activity:${entry.sourceKey}`,
      payload: {
        body: entry.body,
        ...(interim ? { interim } : {}),
        ...(detail ? { detail } : {}),
        ...(entry.pawsLinks ? { pawsLinks: true } : {}),
        ...(entry.origin ? { origin: entry.origin } : {}),
      },
      now: entry.now,
    });
  }
}

export const SESSION_ACTIVITY_LIMIT = 500;

// Invariant: Match the same per-item messages as the issue reader. A shared tracker session must not supply a sibling issue's preview.
export function* latestSessionMessagesSteps(
  q: Q,
  items: readonly { id: string; pawsOnly: boolean }[],
) {
  const latest = new Map<string, { id: number; at: string; preview: string }>();
  if (!items.length) return latest;
  const t = q.t.sessionActivity;
  const native = items.filter((row) => row.pawsOnly).map((row) => row.id);
  const rows = yield* q.all(
    q.orm
      .selectDistinctOn([t.itemId], {
        itemId: t.itemId,
        id: t.id,
        at: t.createdAt,
        preview: sql<string>`left(${t.body}, 240)`,
      })
      .from(t)
      .where(
        and(
          inArray(
            t.itemId,
            items.map((row) => row.id),
          ),
          or(inArray(t.itemId, native), isNotNull(t.author)),
        ),
      )
      .orderBy(t.itemId, desc(t.createdAt), desc(t.id)),
  );
  for (const row of rows)
    if (row.itemId)
      latest.set(row.itemId, {
        id: row.id,
        at: new Date(row.at).toISOString(),
        preview: row.preview,
      });
  return latest;
}

/* Invariant: The entries of an item's session, oldest first: those that name the item, and those posted to its session without naming an item. Only the newest `SESSION_ACTIVITY_LIMIT` are returned. */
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
    .flatMap((row) =>
      isSessionActivityKind(row.kind)
        ? [{ ...row, kind: row.kind, author: row.author as MessageAuthor | null }]
        : [],
    );
}

const SESSION_ACTION_KEY = "paws-action:";

type SessionAction = {
  item: { id: string; sessionId: string; key: string };
  workspaceId: string;
  userId: string;
  action: string;
  body: string;
  /* Why: Unique for this action, so a replay records it once. */
  key: string;
  /* Why: The line carries the text that the person wrote to the agent. */
  message?: true;
  origin?: MirrorOrigin | null;
  now: number;
};

export function* recordSessionActionSteps(q: Q, input: SessionAction): Steps<void> {
  yield* recordSessionActivitySteps(q, {
    sessionId: input.item.sessionId,
    itemId: input.item.id,
    kind: "action",
    body: input.body,
    sourceKey: `${SESSION_ACTION_KEY}${input.key}`,
    author: input.message ? "person_message" : "person",
    ...(input.origin ? { origin: input.origin } : {}),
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
