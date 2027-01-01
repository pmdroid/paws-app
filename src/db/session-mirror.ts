import { storedRow } from "./stored-row";
import type {
  SessionMirrorEventKind,
  SessionMirrorDeliveryOutcome,
  SessionMirrorInboundKind,
  SessionMirrorInboundOutcome,
} from "./schema-pg";
import {
  and,
  desc,
  eq,
  inArray,
  isNull,
  isNotNull,
  ne,
  lt,
  lte,
  notExists,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { openQuestionFilter } from "./question-handoffs";
import { flowOpenSteps } from "./session-done";
import { itemTrackerSessionSteps } from "./tracker-session";
import { ulid } from "../core";
import { afterCommit, type Q, type Steps } from "./db";
import { sessionMirrorEvent, sessionMirrorInbound } from "./schema-pg";

export type {
  SessionMirrorEventKind,
  SessionMirrorDeliveryOutcome,
  SessionMirrorInboundKind,
  SessionMirrorInboundOutcome,
};

export type SessionMirrorEventRecord = {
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

export function onSessionMirrorEvent(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function eventRecord(row: typeof sessionMirrorEvent.$inferSelect): SessionMirrorEventRecord {
  storedRow(sessionMirrorEvent, row, row.id);
  return {
    id: row.id,
    eventId: row.eventId,
    provider: row.provider,
    sessionId: row.sessionId,
    itemId: row.itemId,
    issueExternalId: row.issueExternalId,
    issueKey: row.issueKey,
    kind: row.kind,
    payload: JSON.parse(row.payload) as Record<string, unknown>,
    occurredAt: row.occurredAt,
    attempts: row.attempts,
    outcome: row.outcome,
    lastError: row.lastError,
  };
}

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

/* Why: Whether the source of this work can show its Paws session. */
export function* itemMirroredSteps(q: Q, itemId: string): Steps<boolean> {
  return (yield* mirroredItemSteps(q, { itemId })) !== null;
}

export function* emitSessionMirrorEventSteps(
  q: Q,
  event: {
    itemId: string;
    kind: SessionMirrorEventKind;
    /* Why: Stable for the same event, so a replay stores it once. */
    eventId: string;
    payload?: object;
    now: number;
  },
): Steps<boolean> {
  const item = yield* mirroredItemSteps(q, { itemId: event.itemId });
  if (item === null) return false;
  return yield* insertEventSteps(q, item, { ...event, payload: event.payload ?? {} });
}

const ENDED_STATES: readonly string[] = ["completed", "merged", "cancelled", "failed"];

type SessionStateChange = {
  itemId: string;
  from: string;
  to: string;
  event: string;
  version: number;
};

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

/* Invariant: Called with the lock of the item. Work that is merged or completed ends its session with its run, so an open run
 * sends the end later, when `saveWorkflowRunSteps` ends it. That needs the same lock, so exactly one of the two sends it. */
export function* emitSessionMirrorTransitionSteps(
  q: Q,
  change: SessionStateChange & { now: number },
): Steps<void> {
  const waits =
    (change.to === "merged" || change.to === "completed") &&
    (yield* flowOpenSteps(q, change.itemId));
  for (const event of sessionMirrorTransitions(change))
    if (!waits || event.kind !== "session_ended")
      yield* emitSessionMirrorEventSteps(q, { ...event, itemId: change.itemId, now: change.now });
}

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

function openDelivery(q: Q) {
  const { question, sessionMirrorEvent: event } = q.t;
  return and(
    eq(event.itemId, question.itemId),
    eq(event.eventId, sql`'question:' || ${question.id} || ':opened'`),
    eq(event.kind, "question_opened"),
    openQuestionFilter(q),
  );
}

export function* questionDeliverySteps(q: Q, ids?: readonly string[]) {
  const { question, sessionMirrorEvent: event } = q.t;
  const failed = new Map<
    string,
    { provider: string; undeliveredTo: string; error: string; at: number }
  >();
  if (ids?.length === 0) return failed;
  const rows = yield* q.all(
    q.orm
      .select({
        questionId: question.id,
        itemId: event.itemId,
        provider: event.provider,
        error: event.lastError,
        at: event.deliveredAt,
        openedAt: event.occurredAt,
      })
      .from(question)
      .innerJoin(event, openDelivery(q))
      .where(
        and(
          ids ? inArray(question.id, [...ids]) : undefined,
          or(
            eq(event.outcome, "failed"),
            and(isNull(event.outcome), isNull(event.nextAttemptAt), isNotNull(event.lastError)),
          ),
        ),
      )
      .orderBy(desc(event.deliveredAt), desc(event.id)),
  );
  for (const row of rows) {
    if (!(yield* itemTrackerSessionSteps(q, row.itemId)).mirrorQuestions) continue;
    failed.set(row.questionId, {
      provider: row.provider,
      undeliveredTo: q.trackerLabels?.get(row.provider) ?? row.provider,
      error: row.error ?? "Delivery failed",
      at: row.at ?? row.openedAt,
    });
  }
  return failed;
}

export function* retryFailedQuestionsSteps(
  q: Q,
  before: number,
  maxAttempts: number,
  providers: readonly string[],
) {
  if (providers.length === 0) return;
  const { question, sessionMirrorEvent: event } = q.t;
  yield* q.exec(
    q.orm
      .update(event)
      .set({
        attempts: maxAttempts - 1,
        deliveredAt: null,
        outcome: null,
      })
      .where(
        and(
          eq(event.outcome, "failed"),
          lte(event.deliveredAt, before),
          inArray(event.provider, [...providers]),
          inArray(
            event.id,
            q.orm.select({ id: event.id }).from(event).innerJoin(question, openDelivery(q)),
          ),
        ),
      ),
  );
}

/* Why: Claim the next undelivered event of one of these plugins. A session's events are claimed one at a time, oldest first, so the mirror sees them in order. */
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
                or(
                  ne(earlier.kind, "question_opened"),
                  isNull(earlier.nextAttemptAt),
                  lte(earlier.nextAttemptAt, claim.now),
                ),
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

/* Why: Count a failed delivery. Below `maxAttempts` the claim is released until `nextAttemptAt`; at the limit the delivery is settled as failed, so the session's later events can go out. */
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
  storedRow(sessionMirrorInbound, row, row.dedupeKey);
  return {
    dedupeKey: row.dedupeKey,
    instance: row.instance,
    eventId: row.eventId,
    sessionId: row.sessionId,
    kind: row.kind,
    actorId: row.actorId,
    questionId: row.questionId,
    body: row.body,
    occurredAtMs: row.occurredAtMs,
    receivedAt: row.receivedAt,
    attempts: row.attempts,
    outcome: row.outcome,
    lastError: row.lastError,
  };
}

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

/* Invariant: Count a failed attempt: released until `nextAttemptAt`, or settled as failed at the limit. */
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

export function* mirroredSessionItemSteps(q: Q, input: { sessionId: string; provider: string }) {
  const { workItem } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ itemId: workItem.id, issueExternalId: workItem.issueExternalId })
      .from(workItem)
      .where(
        and(eq(workItem.sessionId, input.sessionId), eq(workItem.issueProvider, input.provider)),
      )
      .orderBy(desc(workItem.id))
      .limit(1),
  );
  return row?.issueExternalId
    ? { itemId: row.itemId, issueExternalId: row.issueExternalId, provider: input.provider }
    : null;
}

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
