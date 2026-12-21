import { bigint, check, index, pgTable, text } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { workItem } from "./items";
import { mcpGrant } from "./mcp";
import { workspace } from "./workspace";

/**
 * Where a work item came from when an outside agent added it through MCP: the connection that
 * added it and a digest of that first request. The client name is read through the connection,
 * whose row stays after it is revoked. A start the connection asked for waits here until a
 * person starts or dismisses the item.
 */
export const workMcpOrigin = pgTable(
  "work_mcp_origin",
  {
    itemId: text("item_id")
      .primaryKey()
      .references(() => workItem.id),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    /** The MCP connection (grant) that added the item. */
    grantId: text("grant_id")
      .notNull()
      .references(() => mcpGrant.id),
    /** Digest of the first `add_work` request, for the idempotency conflict check. */
    requestDigest: text("request_digest").notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    /** When `start_work` asked for a start that still waits for a person. */
    startRequestedAt: bigint("start_requested_at", { mode: "number" }),
    startRequestedGrantId: text("start_requested_grant_id").references(() => mcpGrant.id),
  },
  (table) => [
    index("work_mcp_origin_grant").on(table.grantId),
    check(
      "work_mcp_origin_start_request",
      sql`(start_requested_at IS NULL) = (start_requested_grant_id IS NULL)`,
    ),
  ],
);
