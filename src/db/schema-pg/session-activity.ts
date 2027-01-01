import { SESSION_ACTIVITY_KINDS } from "../../core";
import { bigint, check, index, pgTable, primaryKey, text, unique } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { jsonb } from "./types";

/* Why: What a message says. Paws decides from this, so a message can change its words and its key. Only older rows are "announced": an open pull request that leaves no session to finish. Paws repeats the last two notes after a while. */
export const MESSAGE_ABOUTS = [
  "opened",
  "announced",
  "ready",
  "merged",
  "closed",
  "failed",
  "limit",
  "stopped",
  "disk_full",
  "comments_waiting",
] as const;
export type MessageAbout = (typeof MESSAGE_ABOUTS)[number];
export const MESSAGE_AUTHORS = ["person", "person_message", "agent"] as const;
export type MessageAuthor = (typeof MESSAGE_AUTHORS)[number];

/* Why: The Paws session's own record of what it showed: each thought, action, response and error, as the Linear agent session would receive it. The session page reads it, with or without Linear. */
export const sessionActivity = pgTable(
  "session_activity",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    sessionId: text("session_id").notNull(),
    itemId: text("item_id"),
    kind: text({ enum: SESSION_ACTIVITY_KINDS }).notNull(),
    body: text().notNull(),
    /* Why: Where the entry came from, so a replay of the same post records it once. */
    sourceKey: text("source_key").notNull(),
    /* Why: What the entry says happened to the work, for what Paws decides later. Empty for every other entry. */
    about: text({ enum: MESSAGE_ABOUTS }),
    /* Why: Who spoke: a person through Paws, or the agent itself. Empty for what Paws says. */
    author: text({ enum: MESSAGE_AUTHORS }),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [
    unique().on(table.sourceKey),
    index("session_activity_session").on(table.sessionId, table.createdAt, table.id),
    index("session_activity_item").on(table.itemId, table.createdAt, table.id),
    check("session_activity_kind", sql`kind IN ('thought', 'action', 'response', 'error')`),
    check(
      "session_activity_about",
      sql`about IN ('opened','announced','ready','merged','closed','failed','limit','stopped','disk_full','comments_waiting')`,
    ),
    check("session_activity_author", sql`author IN ('person','person_message','agent')`),
  ],
);

/* Why: The plan that Paws last made for the work in a session, with what it needs to go on from there after a restart. It doesn't depend on the plan being sent anywhere. */
export const sessionProgress = pgTable(
  "session_progress",
  {
    sessionId: text("session_id").notNull(),
    generation: bigint({ mode: "number" }).notNull(),
    /* Why: Sibling items can share one session, so each keeps its own plan. */
    identifier: text().notNull(),
    progress: jsonb().notNull(),
  },
  (table) => [primaryKey({ columns: [table.sessionId, table.generation, table.identifier] })],
);
