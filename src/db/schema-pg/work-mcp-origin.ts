import { bigint, index, pgTable, text } from "drizzle-orm/pg-core";
import { workItem } from "./items";
import { mcpGrant } from "./mcp";
import { workspace } from "./workspace";

export const workMcpOrigin = pgTable(
  "work_mcp_origin",
  {
    itemId: text("item_id")
      .primaryKey()
      .references(() => workItem.id),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    grantId: text("grant_id")
      .notNull()
      .references(() => mcpGrant.id),
    requestDigest: text("request_digest").notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [index("work_mcp_origin_grant").on(table.grantId)],
);
