import { sql } from "drizzle-orm";
import { boolean, check, index, pgTable, text } from "drizzle-orm/pg-core";
import { execution } from "./executions";
import { workItem } from "./items";

export const WORK_EXECUTION_PURPOSES = ["check", "review", "implement"] as const;
export type WorkExecutionPurpose = (typeof WORK_EXECUTION_PURPOSES)[number];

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
    purpose: text({ enum: WORK_EXECUTION_PURPOSES }).notNull(),
    /* Invariant: Null only for a turn that waits for its slot, since the commit it starts from is read right before. */
    base: text(),
    head: text(),
    policyDigest: text("policy_digest"),
    /* Invariant: Whoever asked is done with this outcome and it was no use, so the next ask runs again. */
    dropped: boolean().notNull().default(false),
  },
  (table) => [
    index("work_execution_item").on(table.itemId),
    check(
      "work_execution_check_purpose",
      sql`${table.purpose} IN ('check', 'review', 'implement')`,
    ),
    check(
      "work_execution_check_base",
      sql`${table.purpose} = 'implement' OR ${table.base} IS NOT NULL`,
    ),
    check(
      "work_execution_check_head",
      sql`${table.purpose} = 'implement' OR (${table.head} IS NOT NULL AND ${table.policyDigest} IS NOT NULL)`,
    ),
  ],
);
