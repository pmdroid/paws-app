import { bigint, check, index, integer, pgTable, text, unique } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

/**
 * The issue provider plugins that mirror sessions, by plugin name. Each process that installs a
 * mirror lists its plugins here at startup, so a session event is stored only for work whose
 * source can take it.
 */
export const sessionMirrorProvider = pgTable("session_mirror_provider", {
  provider: text().primaryKey(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
});

/**
 * Session events waiting to reach a source plugin's mirror, in the order they happened. The Paws
 * session stays the record; a row here is only a delivery. `outcome` says how the delivery ended.
 */
export const sessionMirrorEvent = pgTable(
  "session_mirror_event",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    /** Stable for the same event, so the plugin can drop a redelivery. */
    eventId: text("event_id").notNull(),
    /** The issue provider plugin behind the work item. */
    provider: text().notNull(),
    /** The Paws session id. */
    sessionId: text("session_id").notNull(),
    itemId: text("item_id").notNull(),
    issueExternalId: text("issue_external_id").notNull(),
    issueKey: text("issue_key").notNull(),
    kind: text().notNull(),
    payload: text().notNull(),
    occurredAt: bigint("occurred_at", { mode: "number" }).notNull(),
    deliveredAt: bigint("delivered_at", { mode: "number" }),
    outcome: text(),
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
    index("session_mirror_event_session").on(table.sessionId, table.kind, table.id),
    check(
      "session_mirror_event_kind",
      sql`kind IN ('session_started', 'thought', 'action', 'response', 'error', 'plan', 'question_opened', 'question_answered', 'waiting_on_person', 'summary', 'session_ended')`,
    ),
    check(
      "session_mirror_event_outcome",
      sql`outcome IS NULL OR outcome IN ('delivered', 'failed', 'skipped')`,
    ),
    check("session_mirror_event_settled", sql`(delivered_at IS NULL) = (outcome IS NULL)`),
  ],
);

/**
 * Verified events a source plugin sent back for a session: a message, an answer, a stop request.
 * `dedupe_key` is the instance and the plugin's event id, so a redelivery adds nothing.
 */
export const sessionMirrorInbound = pgTable(
  "session_mirror_inbound",
  {
    dedupeKey: text("dedupe_key").primaryKey(),
    instance: text().notNull(),
    eventId: text("event_id").notNull(),
    /** The Paws session id the plugin named. */
    sessionId: text("session_id").notNull(),
    kind: text().notNull(),
    /** The source's own id of the person who acted. */
    actorId: text("actor_id").notNull(),
    questionId: text("answers_question"),
    body: text(),
    occurredAtMs: bigint("occurred_at_ms", { mode: "number" }).notNull(),
    receivedAt: bigint("received_at", { mode: "number" }).notNull(),
    handledAt: bigint("handled_at", { mode: "number" }),
    outcome: text(),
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
