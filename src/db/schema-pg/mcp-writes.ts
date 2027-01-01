import { WORK_ITEM_STATES } from "../../core";
import {
  bigint,
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { mcpGrant } from "./mcp";
import { workspace, workspaceUser } from "./workspace";

export const MCP_WRITE_STATUSES = ["requested", "queued", "applied", "refused"] as const;
export type McpWriteStatus = (typeof MCP_WRITE_STATUSES)[number];

export const mcpWriteRequest = pgTable(
  "mcp_write_request",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    grantId: text("grant_id")
      .notNull()
      .references(() => mcpGrant.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => workspaceUser.id),
    action: text().notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    workId: text("work_id").notNull(),
    workItemId: text("work_item_id"),
    repository: text(),
    state: text({ enum: WORK_ITEM_STATES }),
    expectedVersion: bigint("expected_version", { mode: "number" }).notNull(),
    runId: text("run_id"),
    sessionGeneration: bigint("session_generation", { mode: "number" }),
    status: text({ enum: MCP_WRITE_STATUSES }).notNull(),
    reason: text(),
    preApproved: integer("pre_approved").default(0).notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    decidedAt: bigint("decided_at", { mode: "number" }),
    decidedBy: text("decided_by").references(() => workspaceUser.id),
  },
  (table) => [
    uniqueIndex("mcp_write_request_key").on(table.grantId, table.idempotencyKey),
    index("mcp_write_request_member").on(table.workspaceId, table.userId, table.createdAt),
    check("mcp_write_request_action", sql`action IN ('pause','resume','stop')`),
    check("mcp_write_request_status", sql`status IN ('requested','queued','applied','refused')`),
    check("mcp_write_request_pre_approved", sql`pre_approved IN (0,1)`),
    check(
      "mcp_write_request_state",
      sql`${table.state} IN ('planning', 'proposed', 'queued', 'running', 'paused', 'awaiting_input', 'recovering', 'verifying', 'failed', 'merge_queue', 'manual', 'completed', 'merged', 'cancelled')`,
    ),
  ],
);

export const mcpPreApproval = pgTable(
  "mcp_pre_approval",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    userId: text("user_id")
      .notNull()
      .references(() => workspaceUser.id),
    action: text().notNull(),
    repository: text().notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.userId, table.action, table.repository],
      name: "mcp_pre_approval_pk",
    }),
    check("mcp_pre_approval_action", sql`action IN ('pause','resume','stop')`),
    check(
      "mcp_pre_approval_repository",
      sql`repository = lower(repository) AND repository ~ '^[a-z0-9_.-]+/[a-z0-9_.-]+$'`,
    ),
  ],
);
