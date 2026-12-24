import { bigint, check, index, pgTable, text, unique } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

/* Why: The Paws session's own record of what it showed: each thought, action, response and error, as the Linear agent session would receive it. The session page reads it, with or without Linear. */
export const sessionActivity = pgTable(
  "session_activity",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    sessionId: text("session_id").notNull(),
    itemId: text("item_id"),
    kind: text().notNull(),
    body: text().notNull(),
    /* Why: Where the entry came from, so a replay of the same post records it once. */
    sourceKey: text("source_key").notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [
    unique().on(table.sourceKey),
    index("session_activity_session").on(table.sessionId, table.createdAt, table.id),
    index("session_activity_item").on(table.itemId, table.createdAt, table.id),
    check("session_activity_kind", sql`kind IN ('thought', 'action', 'response', 'error')`),
  ],
);
