import { bigint, check, index, pgTable, text } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { mcpGrant } from "./mcp";
import { workspace, workspaceUser } from "./workspace";

/**
 * One row for each time a person starts or dismisses proposed work, or is refused: who acted,
 * which way in they used, the MCP connection behind the item when there is one, and the item.
 * The item id is plain text, so a refused attempt is kept for an item that no longer exists. It
 * never holds a token or the brief.
 */
export const workStartAudit = pgTable(
  "work_start_audit",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    itemId: text("item_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => workspaceUser.id),
    action: text().notNull(),
    /** `dashboard`, or `mcp_advance` for a start an MCP client advances itself. */
    wayIn: text("way_in").notNull(),
    grantId: text("grant_id").references(() => mcpGrant.id),
    outcome: text().notNull(),
    /** The refusal reason code when `outcome` is `denied`. */
    reason: text(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [
    index("work_start_audit_item").on(table.itemId, table.id),
    check("work_start_audit_action", sql`action IN ('start','dismiss')`),
    check("work_start_audit_way_in", sql`way_in IN ('dashboard','mcp_advance')`),
    check("work_start_audit_outcome", sql`outcome IN ('allowed','denied')`),
  ],
);
