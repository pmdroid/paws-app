import { bigint, check, index, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { workItem } from "./items";

/**
 * A file of a work item that has no outside issue: one a person attached for the agent to read
 * (`input`), or one the work produced (`output`). The bytes live in the evidence object store under
 * the same id.
 */
export const workItemFile = pgTable(
  "work_item_file",
  {
    id: text().primaryKey(),
    itemId: text("item_id")
      .notNull()
      .references(() => workItem.id, { onDelete: "cascade" }),
    direction: text().notNull(),
    /** Who added it: a person, the agent, or a source plugin copying an issue attachment. */
    source: text().notNull(),
    filename: text().notNull(),
    mediaType: text("media_type").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    sha256: text().notNull(),
    /** The Paws account that added it, for a person. */
    addedBy: text("added_by"),
    grantId: text("grant_id"),
    /** The run that produced it, for an output. */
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
