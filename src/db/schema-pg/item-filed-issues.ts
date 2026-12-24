import { bigint, boolean, check, pgTable, primaryKey, text } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { workItem } from "./items";

export const itemFiledIssue = pgTable(
  "item_filed_issue",
  {
    itemId: text("item_id")
      .notNull()
      .references(() => workItem.id),
    sourceKind: text("source_kind").notNull(),
    sourceRef: text("source_ref").notNull(),
    identifier: text().notNull(),
    title: text().notNull(),
    url: text(),
    started: boolean().notNull(),
    runId: text("run_id"),
    filedAt: bigint("filed_at", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.itemId, table.sourceKind, table.sourceRef] }),
    check("item_filed_issue_source_kind", sql`source_kind ~ '^[a-z][a-z0-9_-]*$'`),
  ],
);
