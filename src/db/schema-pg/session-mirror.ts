import {
  bigint,
  check,
  index,
  integer,
  pgTable,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

/* Why: The issue provider plugins that mirror sessions, by plugin name. Each process that installs a mirror lists its plugins here at startup, so a session event is stored only for work whose source can take it. */
export const sessionMirrorProvider = pgTable("session_mirror_provider", {
  provider: text().primaryKey(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
});

/* Why: `plan`, `waiting_on_person` and `summary` are only in rows from before `status`, which says all three. */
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
  "status",
] as const;
export type SessionMirrorEventKind = (typeof SESSION_MIRROR_EVENT_KINDS)[number];
export const SESSION_MIRROR_DELIVERY_OUTCOMES = ["delivered", "failed", "skipped"] as const;
export type SessionMirrorDeliveryOutcome = (typeof SESSION_MIRROR_DELIVERY_OUTCOMES)[number];

export const sessionMirrorEvent = pgTable(
  "session_mirror_event",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    /* Why: Stable for the same event, so the plugin can drop a redelivery. */
    eventId: text("event_id").notNull(),
    provider: text().notNull(),
    sessionId: text("session_id").notNull(),
    itemId: text("item_id").notNull(),
    issueExternalId: text("issue_external_id").notNull(),
    issueKey: text("issue_key").notNull(),
    kind: text({ enum: SESSION_MIRROR_EVENT_KINDS }).notNull(),
    payload: text().notNull(),
    occurredAt: bigint("occurred_at", { mode: "number" }).notNull(),
    deliveredAt: bigint("delivered_at", { mode: "number" }),
    outcome: text({ enum: SESSION_MIRROR_DELIVERY_OUTCOMES }),
    attempts: integer().default(0).notNull(),
    nextAttemptAt: bigint("next_attempt_at", { mode: "number" }),
    claimedBy: text("claimed_by"),
    claimExpiresAt: bigint("claim_expires_at", { mode: "number" }),
    lastError: text("last_error"),
  },
  (table) => [
    unique().on(table.eventId),
    index("session_mirror_event_pending")
      .on(table.sessionId, table.id)
      .where(sql`delivered_at IS NULL`),
    /* Invariant: At most one status of a piece of work waits. Its words are made right before it is sent. */
    uniqueIndex("session_mirror_event_status")
      .on(table.itemId)
      .where(sql`kind = 'status' AND delivered_at IS NULL`),
    index("session_mirror_event_session").on(table.sessionId, table.kind, table.id),
    check(
      "session_mirror_event_kind",
      sql`kind IN ('session_started', 'thought', 'action', 'response', 'error', 'plan', 'question_opened', 'question_answered', 'waiting_on_person', 'summary', 'session_ended', 'status')`,
    ),
    check(
      "session_mirror_event_outcome",
      sql`outcome IS NULL OR outcome IN ('delivered', 'failed', 'skipped')`,
    ),
    check("session_mirror_event_settled", sql`(delivered_at IS NULL) = (outcome IS NULL)`),
  ],
);

export const SESSION_MIRROR_INBOUND_KINDS = ["message", "answer", "stop"] as const;
export type SessionMirrorInboundKind = (typeof SESSION_MIRROR_INBOUND_KINDS)[number];
export const SESSION_MIRROR_INBOUND_OUTCOMES = ["applied", "refused", "failed"] as const;
export type SessionMirrorInboundOutcome = (typeof SESSION_MIRROR_INBOUND_OUTCOMES)[number];

/* Why: Verified events a source plugin sent back for a session: a message, an answer, a stop request. `dedupe_key` is the instance and the plugin's event id, so a redelivery adds nothing. */
export const sessionMirrorInbound = pgTable(
  "session_mirror_inbound",
  {
    dedupeKey: text("dedupe_key").primaryKey(),
    instance: text().notNull(),
    eventId: text("event_id").notNull(),
    sessionId: text("session_id").notNull(),
    kind: text({ enum: SESSION_MIRROR_INBOUND_KINDS }).notNull(),
    actorId: text("actor_id").notNull(),
    questionId: text("answers_question"),
    body: text(),
    occurredAtMs: bigint("occurred_at_ms", { mode: "number" }).notNull(),
    receivedAt: bigint("received_at", { mode: "number" }).notNull(),
    handledAt: bigint("handled_at", { mode: "number" }),
    outcome: text({ enum: SESSION_MIRROR_INBOUND_OUTCOMES }),
    attempts: integer().default(0).notNull(),
    nextAttemptAt: bigint("next_attempt_at", { mode: "number" }),
    claimedBy: text("claimed_by"),
    claimExpiresAt: bigint("claim_expires_at", { mode: "number" }),
    lastError: text("last_error"),
  },
  (table) => [
    index("session_mirror_inbound_pending")
      .on(table.receivedAt)
      .where(sql`handled_at IS NULL`),
    index("session_mirror_inbound_session").on(table.sessionId, table.occurredAtMs),
    check("session_mirror_inbound_kind", sql`kind IN ('message', 'answer', 'stop')`),
    check(
      "session_mirror_inbound_outcome",
      sql`outcome IS NULL OR outcome IN ('applied', 'refused', 'failed')`,
    ),
    check("session_mirror_inbound_handled", sql`(handled_at IS NULL) = (outcome IS NULL)`),
  ],
);
