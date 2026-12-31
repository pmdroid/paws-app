import { sql } from "drizzle-orm";
import { check, index, pgTable, text } from "drizzle-orm/pg-core";
import { execution } from "./executions";
import { workItem } from "./items";

/* Invariant: What an execution does for a work item. Its rights end when the head is no longer the item's candidate. */
export const workExecution = pgTable(
  "work_execution",
  {
    executionId: text("execution_id")
      .primaryKey()
      .references(() => execution.id),
    itemId: text("item_id")
      .notNull()
      .references(() => workItem.id),
    purpose: text().$type<"check" | "review" | "implement">().notNull(),
    base: text().notNull(),
    head: text(),
    policyDigest: text("policy_digest"),
  },
  (table) => [
    index("work_execution_item").on(table.itemId),
    check(
      "work_execution_check_purpose",
      sql`${table.purpose} IN ('check', 'review', 'implement')`,
    ),
    check(
      "work_execution_check_head",
      sql`${table.purpose} = 'implement' OR (${table.head} IS NOT NULL AND ${table.policyDigest} IS NOT NULL)`,
    ),
  ],
);
