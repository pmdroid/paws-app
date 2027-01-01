import { bigint, check, index, pgTable, primaryKey, text, unique } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { jsonb } from "./types";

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
    /* Why: What the entry says happened to the work, for what Paws decides later. Empty for every other entry. */
    about: text(),
    /* Why: Who spoke: a person through Paws, or the agent itself. Empty for what Paws says. */
    author: text(),
    /* Why: Entries that are counted or spaced out name their series and their place in it. */
    series: text(),
    seriesNumber: bigint("series_number", { mode: "number" }),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [
    unique().on(table.sourceKey),
    index("session_activity_session").on(table.sessionId, table.createdAt, table.id),
    index("session_activity_item").on(table.itemId, table.createdAt, table.id),
    check("session_activity_kind", sql`kind IN ('thought', 'action', 'response', 'error')`),
    check(
      "session_activity_about",
      sql`about IN ('opened', 'ready', 'merged', 'closed', 'failed', 'limit', 'stopped')`,
    ),
    check("session_activity_author", sql`author IN ('person', 'person_message', 'agent')`),
    check("session_activity_series", sql`(series IS NULL) = (series_number IS NULL)`),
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
    plan: jsonb().notNull(),
    agentSteps: jsonb("agent_steps"),
    hostPlan: jsonb("host_plan"),
    phase: text(),
    waits: jsonb(),
    restartVersion: bigint("restart_version", { mode: "number" }),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.sessionId, table.generation, table.identifier],
      name: "session_progress_pk",
    }),
  ],
);
