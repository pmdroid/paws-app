import { bigint, check, pgTable, text } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { workItem } from "./items";
import { mcpGrant } from "./mcp";
import { workspace, workspaceUser } from "./workspace";

/**
 * How a work item came in from outside Paws's own pages: the way in, the member who proposed it,
 * the connection it came through and that client's name as it was then. `start_requested_at` is
 * set while a start asked through that way waits for a person.
 */
export const workItemOrigin = pgTable(
  "work_item_origin",
  {
    itemId: text("item_id")
      .primaryKey()
      .references(() => workItem.id),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    via: text().notNull(),
    grantId: text("grant_id").references(() => mcpGrant.id, { onDelete: "set null" }),
    clientName: text("client_name").notNull(),
    proposedBy: text("proposed_by")
      .notNull()
      .references(() => workspaceUser.id),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    startRequestedAt: bigint("start_requested_at", { mode: "number" }),
  },
  () => [check("work_item_origin_via", sql`via IN ('mcp')`)],
);
