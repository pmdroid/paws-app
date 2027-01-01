import { bigint, check, index, pgTable, text, unique } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { workItem } from "./items";
import { jsonb } from "./types";

/* Invariant: A message sent to a work item's Paws session, kept until an agent can take it. `state` moves from pending through delivering to delivered or refused. `sequence` keeps one item's messages in the order they were sent. */
export const sessionMessage = pgTable(
  "session_message",
  {
    id: text().primaryKey(),
    itemId: text("item_id")
      .notNull()
      .references(() => workItem.id),
    /* Invariant: The Paws session the message was written on. A replaced session never receives it. */
    sessionId: text("session_id").notNull(),
    workspaceId: text("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    body: text().notNull(),
    requestKey: text("request_key").notNull(),
    /* Why: The source that a person wrote the message in, so it isn't shown there twice. */
    origin: jsonb(),
    sequence: bigint({ mode: "number" }).notNull(),
    state: text().default("pending").notNull(),
    reason: text(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [
    unique("session_message_request_key_unique").on(table.requestKey),
    unique("session_message_item_sequence_unique").on(table.itemId, table.sequence),
    index("session_message_item_state").on(table.itemId, table.state, table.sequence),
    index("session_message_pending")
      .on(table.itemId, table.sequence)
      .where(sql`state IN ('pending','delivering')`),
    check("session_message_sequence_positive", sql`sequence > 0`),
    check("session_message_state", sql`state IN ('pending','delivering','delivered','refused')`),
  ],
);
