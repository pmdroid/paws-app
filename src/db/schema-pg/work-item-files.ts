import { bigint, check, index, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { workItem } from "./items";

export const workItemFile = pgTable(
  "work_item_file",
  {
    id: text().primaryKey(),
    itemId: text("item_id")
      .notNull()
      .references(() => workItem.id, { onDelete: "cascade" }),
    direction: text().notNull(),
    source: text().notNull(),
    filename: text().notNull(),
    mediaType: text("media_type").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    sha256: text().notNull(),
    addedBy: text("added_by"),
    grantId: text("grant_id"),
    runId: text("run_id"),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [
    uniqueIndex("work_item_file_content").on(
      table.itemId,
      table.direction,
      table.filename,
      table.sha256,
    ),
    index("work_item_file_item").on(table.itemId, table.createdAt),
    check("work_item_file_direction", sql`direction IN ('input', 'output')`),
    check("work_item_file_source", sql`source IN ('person', 'agent', 'source', 'mcp')`),
    check("work_item_file_mcp_grant", sql`(source = 'mcp') = (grant_id IS NOT NULL)`),
  ],
);
