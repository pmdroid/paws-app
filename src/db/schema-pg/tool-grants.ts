import { bigint, check, index, integer, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { connection } from "./connections";
import { workspace } from "./workspace";

/** One shared read an admin granted. Revoking deletes the row. */
export const toolGrant = pgTable(
  "tool_grant",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    connectionId: text("connection_id")
      .notNull()
      .references(() => connection.id, { onDelete: "cascade" }),
    destination: text().notNull(),
    teamId: text("team_id").notNull().default(""),
    channelId: text("channel_id").notNull().default(""),
    operation: text().notNull(),
    resource: text().notNull(),
    modelProvider: text("model_provider").notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [
    check("tool_grant_destination", sql`destination IN ('slack_channel','planning','code')`),
    check(
      "tool_grant_channel",
      sql`(destination = 'slack_channel') = (team_id <> '' AND channel_id <> '')`,
    ),
    uniqueIndex("tool_grant_unique").on(
      table.workspaceId,
      table.connectionId,
      table.destination,
      table.teamId,
      table.channelId,
      table.operation,
      table.resource,
      table.modelProvider,
    ),
  ],
);

/** Payload-free decisions: no arguments, results or Slack text. */
export const toolGrantAudit = pgTable(
  "tool_grant_audit",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    actor: text().notNull(),
    connectionId: text("connection_id"),
    operation: text().notNull(),
    surface: text().notNull(),
    decision: text().notNull(),
    reason: text().notNull(),
    durationMs: integer("duration_ms").notNull(),
    requestId: text("request_id").notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [
    check("tool_grant_audit_surface", sql`surface IN ('tool','publication','reuse')`),
    check("tool_grant_audit_decision", sql`decision IN ('allow','deny')`),
    index("tool_grant_audit_workspace").on(table.workspaceId, table.createdAt),
  ],
);
