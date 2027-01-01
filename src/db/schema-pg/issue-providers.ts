import { ISSUE_CLOSED_OUTCOMES } from "../../core";
import { bigint, check, index, integer, pgTable, text } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

export const ISSUE_PROVIDER_EVENT_OUTCOMES = ["handled", "refused", "stale", "failed"] as const;
export type IssueProviderEventOutcome = (typeof ISSUE_PROVIDER_EVENT_OUTCOMES)[number];

/* Why: Verified events from issue providers, one row per provider event. `dedupe_key` is the instance and the provider's event id, so a redelivery or a poll that sees the same event again adds nothing. Rows wait unhandled until the intake worker claims them; `outcome` says what core did. */
export const issueProviderEvent = pgTable(
  "issue_provider_event",
  {
    dedupeKey: text("dedupe_key").primaryKey(),
    instance: text().notNull(),
    eventId: text("event_id").notNull(),
    externalId: text("external_id").notNull(),
    issueKey: text("issue_key"),
    event: text().notNull(),
    outcome: text({ enum: ISSUE_PROVIDER_EVENT_OUTCOMES }),
    actorId: text("actor_id"),
    closeOutcome: text("close_outcome", { enum: ISSUE_CLOSED_OUTCOMES }),
    source: text().notNull(),
    deliveryId: text("delivery_id"),
    occurredAtMs: bigint("occurred_at_ms", { mode: "number" }).notNull(),
    receivedAt: bigint("received_at", { mode: "number" }).notNull(),
    handledAt: bigint("handled_at", { mode: "number" }),
    attempts: integer().default(0).notNull(),
    nextAttemptAt: bigint("next_attempt_at", { mode: "number" }),
    claimedBy: text("claimed_by"),
    claimExpiresAt: bigint("claim_expires_at", { mode: "number" }),
    lastError: text("last_error"),
  },
  (table) => [
    index("issue_provider_event_pending")
      .on(table.receivedAt)
      .where(sql`handled_at IS NULL`),
    index("issue_provider_event_issue").on(table.instance, table.externalId, table.occurredAtMs),
    check(
      "issue_provider_event_kind",
      sql`event IN ('start_requested', 'issue_changed', 'issue_closed')`,
    ),
    check("issue_provider_event_source", sql`source IN ('webhook', 'poll')`),
    check(
      "issue_provider_event_close_outcome",
      sql`close_outcome IS NULL OR close_outcome IN ('completed', 'cancelled', 'withdrawn')`,
    ),
    check("issue_provider_event_handled", sql`(handled_at IS NULL) = (outcome IS NULL)`),
    check(
      "issue_provider_event_outcome",
      sql`${table.outcome} IN ('handled', 'refused', 'stale', 'failed')`,
    ),
  ],
);

export const issueProviderCursor = pgTable("issue_provider_cursor", {
  instance: text().primaryKey(),
  cursor: text(),
  polledAt: bigint("polled_at", { mode: "number" }).notNull(),
});
