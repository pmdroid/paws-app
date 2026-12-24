import {
  and,
  desc,
  eq,
  inArray,
  isNull,
  lt,
  lte,
  notExists,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { ulid } from "../core";
import { afterCommit, type Q, type Steps } from "./db";
import type { sessionMirrorEvent, sessionMirrorInbound } from "./schema-pg";

export const SESSION_MIRROR_EVENT_KINDS = [
  "session_started",
  "thought",
  "action",
  "response",
  "error",
  "plan",
  "question_opened",
  "question_answered",
  "waiting_on_person",
  "summary",
  "session_ended",
] as const;
export type SessionMirrorEventKind = (typeof SESSION_MIRROR_EVENT_KINDS)[number];

/** How a mirror delivery ended. */
export type SessionMirrorDeliveryOutcome =
  /** The plugin took it. */
  | "delivered"
  /** It kept failing and Paws stopped trying. The session record still holds it. */
  | "failed"
  /** No installed plugin can take it. */
  | "skipped";

/** One session event on its way to a source plugin's mirror. */
export type SessionMirrorEventRecord = {
  /** The position in the store: later events have a higher number. */
  id: number;
  eventId: string;
  provider: string;
  sessionId: string;
  itemId: string;
  issueExternalId: string;
  issueKey: string;
  kind: SessionMirrorEventKind;
  payload: Record<string, unknown>;
  occurredAt: number;
  attempts: number;
  outcome: SessionMirrorDeliveryOutcome | null;
  lastError: string | null;
};

const listeners = new Set<() => void>();

/** Tells the mirror worker of this process that a session event was stored. */
export function onSessionMirrorEvent(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function eventRecord(row: typeof sessionMirrorEvent.$inferSelect): SessionMirrorEventRecord {
  return {
    id: row.id,
    eventId: row.eventId,
    provider: row.provider,
    sessionId: row.sessionId,
    itemId: row.itemId,
    issueExternalId: row.issueExternalId,
    issueKey: row.issueKey,
    kind: row.kind as SessionMirrorEventKind,
    payload: JSON.parse(row.payload) as Record<string, unknown>,
    occurredAt: row.occurredAt,
    attempts: row.attempts,
    outcome: row.outcome as SessionMirrorDeliveryOutcome | null,
    lastError: row.lastError,
  };
}

/**
 * Replace the list of issue provider plugins that mirror sessions with the ones this process
 * installed. Events are stored only for work whose source is on the list.
 */
export function* syncSessionMirrorProvidersSteps(
  q: Q,
  providers: readonly string[],
  now: number,
): Steps<void> {
  const table = q.t.sessionMirrorProvider;
  const names = [...new Set(providers)];
  yield* q.exec(
    names.length === 0
      ? q.orm.delete(table)
      : q.orm.delete(table).where(notInArray(table.provider, names)),
  );
  if (names.length === 0) return;
  yield* q.exec(
    q.orm
      .insert(table)
      .values(names.map((provider) => ({ provider, updatedAt: now })))
      .onConflictDoUpdate({ target: table.provider, set: { updatedAt: now } }),
  );
}

/** Add a plugin a workspace connected while Paws runs. The next start drops the ones not in use. */
export function* addSessionMirrorProviderSteps(q: Q, provider: string, now: number): Steps<void> {
  const table = q.t.sessionMirrorProvider;
  yield* q.exec(
    q.orm
      .insert(table)
      .values({ provider, updatedAt: now })
      .onConflictDoUpdate({ target: table.provider, set: { updatedAt: now } }),
  );
}

type MirroredItem = {
  id: string;
  sessionId: string;
  provider: string;
  externalId: string;
  key: string;
};

/** The item, when its source is an issue provider plugin that mirrors sessions. */
function* mirroredItemSteps(
  q: Q,
  match: { itemId: string } | { sessionKey: string },
): Steps<MirroredItem | null> {
  const { workItem, sessionMirrorProvider } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        id: workItem.id,
        sessionId: workItem.sessionId,
        provider: workItem.issueProvider,
        externalId: workItem.issueExternalId,
        key: workItem.issueKey,
      })
      .from(workItem)
      .innerJoin(sessionMirrorProvider, eq(sessionMirrorProvider.provider, workItem.issueProvider))
      .where(
        and(
          // Work with a session key posts to its outside session itself.
          isNull(workItem.sessionKey),
          "itemId" in match
            ? eq(workItem.id, match.itemId)
            : or(eq(workItem.sessionId, match.sessionKey), eq(workItem.id, match.sessionKey)),
        ),
      )
      .orderBy(desc(workItem.id))
      .limit(1),
  );
  if (!row || row.provider === null || row.externalId === null) return null;
  return {
    id: row.id,
    sessionId: row.sessionId,
    provider: row.provider,
    externalId: row.externalId,
    key: row.key ?? row.externalId,
  };
}

function* insertEventSteps(
  q: Q,
  item: MirroredItem,
  event: { kind: SessionMirrorEventKind; eventId: string; payload: object; now: number },
): Steps<boolean> {
  const table = q.t.sessionMirrorEvent;
  const inserted = yield* q.one(
    q.orm
      .insert(table)
      .values({
        eventId: event.eventId,
        provider: item.provider,
        sessionId: item.sessionId,
        itemId: item.id,
        issueExternalId: item.externalId,
        issueKey: item.key,
        kind: event.kind,
        payload: JSON.stringify(event.payload),
        occurredAt: event.now,
      })
      .onConflictDoNothing({ target: table.eventId })
      .returning({ id: table.id }),
  );
  if (!inserted) return false;
  afterCommit(q, () => {
    for (const listener of listeners) listener();
  });
  return true;
}

/**
 * Store a session event for the item's source plugin, in the transaction that made it happen.
 * Nothing is stored for work whose source mirrors no sessions, or for an event id already stored.
 */
export function* emitSessionMirrorEventSteps(
  q: Q,
  event: {
    itemId: string;
    kind: SessionMirrorEventKind;
    /** Stable for the same event, so a replay stores it once. */
    eventId: string;
    payload?: object;
    now: number;
  },
): Steps<boolean> {
  const item = yield* mirroredItemSteps(q, { itemId: event.itemId });
  if (item === null) return false;
  return yield* insertEventSteps(q, item, { ...event, payload: event.payload ?? {} });
}

/** The states in which a session is over, or stopped with nothing to ask. */
const ENDED_STATES: readonly string[] = ["completed", "merged", "cancelled", "failed"];

type SessionStateChange = {
  itemId: string;
  from: string;
  to: string;
  event: string;
  version: number;
};

/**
 * What a state change means for the session: it started, it waits on a person, or it ended. The
 * item's version makes each event id stable for the same change.
 */
export function sessionMirrorTransitions(change: SessionStateChange) {
  const { itemId, from, to, version } = change;
  const events: { kind: SessionMirrorEventKind; eventId: string; payload?: object }[] = [];
  if (from === to) return events;
  const wasEnded = ENDED_STATES.includes(from);
  if (ENDED_STATES.includes(to)) {
    if (!wasEnded)
      events.push({
        kind: "session_ended",
        eventId: `ended:${itemId}:${version}`,
        payload: { outcome: to, reason: change.event },
      });
    return events;
  }
  if ((from === "queued" || from === "planning" || wasEnded) && to !== "queued")
    events.push({ kind: "session_started", eventId: `started:${itemId}:${version}` });
  if (to === "awaiting_input")
    events.push({
      kind: "waiting_on_person",
      eventId: `waiting:${itemId}:${version}`,
      payload: { reason: change.event },
    });
  return events;
}

/** Store what a state change means for the session. */
export function* emitSessionMirrorTransitionSteps(
  q: Q,
  change: SessionStateChange & { now: number },
): Steps<void> {
  for (const event of sessionMirrorTransitions(change))
    yield* emitSessionMirrorEventSteps(q, { ...event, itemId: change.itemId, now: change.now });
}

/**
 * Store the session's plan or summary when it differs from the last one stored. `sessionKey` is
 * the key session updates are published under: the Paws session id, or the item id.
 */
export function* emitSessionMirrorUpdateSteps(
  q: Q,
  update: { sessionKey: string; kind: "plan" | "summary"; payload: object; now: number },
): Steps<boolean> {
  const item = yield* mirroredItemSteps(q, { sessionKey: update.sessionKey });
  if (item === null) return false;
  const table = q.t.sessionMirrorEvent;
  const payload = JSON.stringify(update.payload);
  const last = yield* q.one(
    q.orm
      .select({ payload: table.payload })
      .from(table)
      .where(and(eq(table.sessionId, item.sessionId), eq(table.kind, update.kind)))
      .orderBy(desc(table.id))
      .limit(1),
  );
  if (last?.payload === payload) return false;
  return yield* insertEventSteps(q, item, {
    kind: update.kind,
    eventId: `${update.kind}:${item.sessionId}:${ulid(update.now)}`,
    payload: update.payload,
    now: update.now,
  });
}

/** Every stored event of a session, oldest first. */
export function* sessionMirrorEventsSteps(
  q: Q,
  sessionId: string,
): Steps<SessionMirrorEventRecord[]> {
  const table = q.t.sessionMirrorEvent;
  const rows = yield* q.all(
    q.orm.select().from(table).where(eq(table.sessionId, sessionId)).orderBy(table.id),
  );
  return rows.map(eventRecord);
}

/**
 * Claim the next undelivered event of one of these plugins. A session's events are claimed one at
 * a time, oldest first, so the mirror sees them in order.
 */
export function* claimNextSessionMirrorEventSteps(
  q: Q,
  claim: { owner: string; now: number; leaseMs: number; providers: readonly string[] },
): Steps<SessionMirrorEventRecord | null> {
  if (claim.providers.length === 0) return null;
  const table = q.t.sessionMirrorEvent;
  const candidate = alias(table, "candidate");
  const earlier = alias(table, "earlier");
  const head = q.orm
    .select({ id: candidate.id })
    .from(candidate)
    .where(
      and(
        isNull(candidate.deliveredAt),
        inArray(candidate.provider, [...claim.providers]),
        or(isNull(candidate.claimExpiresAt), lte(candidate.claimExpiresAt, claim.now)),
        or(isNull(candidate.nextAttemptAt), lte(candidate.nextAttemptAt, claim.now)),
        notExists(
          q.orm
            .select({ one: sql`1` })
            .from(earlier)
            .where(
              and(
                isNull(earlier.deliveredAt),
                eq(earlier.sessionId, candidate.sessionId),
                lt(earlier.id, candidate.id),
              ),
            ),
        ),
      ),
    )
    .orderBy(candidate.id)
    .limit(1);
  const row = yield* q.one(
    q.orm
      .update(table)
      .set({ claimedBy: claim.owner, claimExpiresAt: claim.now + claim.leaseMs })
      .where(
        and(
          inArray(table.id, head),
          isNull(table.deliveredAt),
          or(isNull(table.claimExpiresAt), lte(table.claimExpiresAt, claim.now)),
        ),
      )
      .returning(),
  );
  return row ? eventRecord(row) : null;
}

/** Record how a claimed delivery ended. Only the claim's owner can settle it. */
export function* settleSessionMirrorEventSteps(
  q: Q,
  id: number,
  input: { owner: string; outcome: SessionMirrorDeliveryOutcome; now: number; error?: string },
): Steps<boolean> {
  const table = q.t.sessionMirrorEvent;
  const rows = yield* q.all(
    q.orm
      .update(table)
      .set({
        outcome: input.outcome,
        deliveredAt: input.now,
        claimedBy: null,
        claimExpiresAt: null,
        ...(input.error === undefined ? {} : { lastError: input.error }),
      })
      .where(and(eq(table.id, id), eq(table.claimedBy, input.owner), isNull(table.deliveredAt)))
      .returning({ id: table.id }),
  );
  return rows.length > 0;
}

/**
 * Count a failed delivery. Below `maxAttempts` the claim is released until `nextAttemptAt`; at the
 * limit the delivery is settled as failed, so the session's later events can go out.
 */
export function* retrySessionMirrorEventSteps(
  q: Q,
  id: number,
  input: { owner: string; error: string; nextAttemptAt: number; maxAttempts: number; now: number },
): Steps<"retry" | "failed" | null> {
  const table = q.t.sessionMirrorEvent;
  const held = and(eq(table.id, id), eq(table.claimedBy, input.owner), isNull(table.deliveredAt));
  const current = yield* q.one(q.orm.select({ attempts: table.attempts }).from(table).where(held));
  if (current === undefined) return null;
  const attempts = current.attempts + 1;
  const failed = attempts >= input.maxAttempts;
  yield* q.exec(
    q.orm
      .update(table)
      .set({
        attempts,
        lastError: input.error,
        nextAttemptAt: failed ? null : input.nextAttemptAt,
        claimedBy: null,
        claimExpiresAt: null,
        ...(failed ? { outcome: "failed", deliveredAt: input.now } : {}),
      })
      .where(held),
  );
  return failed ? "failed" : "retry";
}

/** What Paws did with an event a source plugin sent back. */
export type SessionMirrorInboundOutcome =
  /** Paws did what the person asked. */
  | "applied"
  /** Paws refused it: an unknown session, a person who may not act, a closed question. */
  | "refused"
  /** It kept failing and Paws stopped trying. */
  | "failed";

export type SessionMirrorInboundKind = "message" | "answer" | "stop";

export type SessionMirrorInboundRecord = {
  dedupeKey: string;
  instance: string;
  eventId: string;
  sessionId: string;
  kind: SessionMirrorInboundKind;
  actorId: string;
  questionId: string | null;
  body: string | null;
  occurredAtMs: number;
  receivedAt: number;
  attempts: number;
  outcome: SessionMirrorInboundOutcome | null;
  lastError: string | null;
};

export type SessionMirrorInboundInsert = Pick<
  SessionMirrorInboundRecord,
  "instance" | "eventId" | "sessionId" | "kind" | "actorId" | "questionId" | "body" | "occurredAtMs"
>;

function inboundRecord(row: typeof sessionMirrorInbound.$inferSelect): SessionMirrorInboundRecord {
  return {
    dedupeKey: row.dedupeKey,
    instance: row.instance,
    eventId: row.eventId,
    sessionId: row.sessionId,
    kind: row.kind as SessionMirrorInboundKind,
    actorId: row.actorId,
    questionId: row.questionId,
    body: row.body,
    occurredAtMs: row.occurredAtMs,
    receivedAt: row.receivedAt,
    attempts: row.attempts,
    outcome: row.outcome as SessionMirrorInboundOutcome | null,
    lastError: row.lastError,
  };
}

/** Store verified events from a mirror. An event already stored is left as it is. */
export function* commitSessionMirrorInboundSteps(
  q: Q,
  events: readonly SessionMirrorInboundInsert[],
  now: number,
): Steps<string[]> {
  if (events.length === 0) return [];
  const table = q.t.sessionMirrorInbound;
  const rows = yield* q.all(
    q.orm
      .insert(table)
      .values(
        events.map((event) => ({
          dedupeKey: `${event.instance}:${event.eventId}`,
          instance: event.instance,
          eventId: event.eventId,
          sessionId: event.sessionId,
          kind: event.kind,
          actorId: event.actorId,
          questionId: event.questionId,
          body: event.body,
          occurredAtMs: event.occurredAtMs,
          receivedAt: now,
        })),
      )
      .onConflictDoNothing({ target: table.dedupeKey })
      .returning({ dedupeKey: table.dedupeKey }),
  );
  return rows.map((row) => row.dedupeKey);
}

export function* sessionMirrorInboundSteps(
  q: Q,
  dedupeKey: string,
): Steps<SessionMirrorInboundRecord | null> {
  const table = q.t.sessionMirrorInbound;
  const row = yield* q.one(q.orm.select().from(table).where(eq(table.dedupeKey, dedupeKey)));
  return row ? inboundRecord(row) : null;
}

/** Claim the next unhandled event. A session's events are claimed one at a time, oldest first. */
export function* claimNextSessionMirrorInboundSteps(
  q: Q,
  claim: { owner: string; now: number; leaseMs: number; instances: readonly string[] },
): Steps<SessionMirrorInboundRecord | null> {
  if (claim.instances.length === 0) return null;
  const table = q.t.sessionMirrorInbound;
  const candidate = alias(table, "candidate");
  const earlier = alias(table, "earlier");
  const head = q.orm
    .select({ dedupeKey: candidate.dedupeKey })
    .from(candidate)
    .where(
      and(
        isNull(candidate.handledAt),
        inArray(candidate.instance, [...claim.instances]),
        or(isNull(candidate.claimExpiresAt), lte(candidate.claimExpiresAt, claim.now)),
        or(isNull(candidate.nextAttemptAt), lte(candidate.nextAttemptAt, claim.now)),
        notExists(
          q.orm
            .select({ one: sql`1` })
            .from(earlier)
            .where(
              and(
                isNull(earlier.handledAt),
                eq(earlier.sessionId, candidate.sessionId),
                or(
                  lt(earlier.occurredAtMs, candidate.occurredAtMs),
                  and(
                    eq(earlier.occurredAtMs, candidate.occurredAtMs),
                    lt(earlier.dedupeKey, candidate.dedupeKey),
                  ),
                ),
              ),
            ),
        ),
      ),
    )
    .orderBy(candidate.receivedAt, candidate.dedupeKey)
    .limit(1);
  const row = yield* q.one(
    q.orm
      .update(table)
      .set({ claimedBy: claim.owner, claimExpiresAt: claim.now + claim.leaseMs })
      .where(
        and(
          inArray(table.dedupeKey, head),
          isNull(table.handledAt),
          or(isNull(table.claimExpiresAt), lte(table.claimExpiresAt, claim.now)),
        ),
      )
      .returning(),
  );
  return row ? inboundRecord(row) : null;
}

/** Record what Paws did with a claimed event. Only the claim's owner can settle it. */
export function* settleSessionMirrorInboundSteps(
  q: Q,
  dedupeKey: string,
  input: { owner: string; outcome: SessionMirrorInboundOutcome; now: number; error?: string },
): Steps<boolean> {
  const table = q.t.sessionMirrorInbound;
  const rows = yield* q.all(
    q.orm
      .update(table)
      .set({
        outcome: input.outcome,
        handledAt: input.now,
        claimedBy: null,
        claimExpiresAt: null,
        ...(input.error === undefined ? {} : { lastError: input.error }),
      })
      .where(
        and(
          eq(table.dedupeKey, dedupeKey),
          eq(table.claimedBy, input.owner),
          isNull(table.handledAt),
        ),
      )
      .returning({ dedupeKey: table.dedupeKey }),
  );
  return rows.length > 0;
}

/** Count a failed attempt: released until `nextAttemptAt`, or settled as failed at the limit. */
export function* retrySessionMirrorInboundSteps(
  q: Q,
  dedupeKey: string,
  input: { owner: string; error: string; nextAttemptAt: number; maxAttempts: number; now: number },
): Steps<"retry" | "failed" | null> {
  const table = q.t.sessionMirrorInbound;
  const held = and(
    eq(table.dedupeKey, dedupeKey),
    eq(table.claimedBy, input.owner),
    isNull(table.handledAt),
  );
  const current = yield* q.one(q.orm.select({ attempts: table.attempts }).from(table).where(held));
  if (current === undefined) return null;
  const attempts = current.attempts + 1;
  const failed = attempts >= input.maxAttempts;
  yield* q.exec(
    q.orm
      .update(table)
      .set({
        attempts,
        lastError: input.error,
        nextAttemptAt: failed ? null : input.nextAttemptAt,
        claimedBy: null,
        claimExpiresAt: null,
        ...(failed ? { outcome: "failed", handledAt: input.now } : {}),
      })
      .where(held),
  );
  return failed ? "failed" : "retry";
}

/** The work item behind a Paws session id, when it came from this issue provider plugin. */
export function* mirroredSessionItemSteps(
  q: Q,
  input: { sessionId: string; provider: string },
): Steps<string | null> {
  const { workItem } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: workItem.id })
      .from(workItem)
      .where(
        and(eq(workItem.sessionId, input.sessionId), eq(workItem.issueProvider, input.provider)),
      )
      .orderBy(desc(workItem.id))
      .limit(1),
  );
  return row?.id ?? null;
}

/** The instance whose start request began work on this issue, among the ones given. */
export function* issueStartInstanceSteps(
  q: Q,
  input: { externalId: string; instances: readonly string[] },
): Steps<string | null> {
  if (input.instances.length === 0) return null;
  const table = q.t.issueProviderEvent;
  const row = yield* q.one(
    q.orm
      .select({ instance: table.instance })
      .from(table)
      .where(
        and(
          eq(table.externalId, input.externalId),
          eq(table.event, "start_requested"),
          eq(table.outcome, "handled"),
          inArray(table.instance, [...input.instances]),
        ),
      )
      .orderBy(desc(table.occurredAtMs))
      .limit(1),
  );
  return row?.instance ?? null;
}
