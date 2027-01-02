import { sql } from "drizzle-orm";
import { bigint, boolean, index, pgTable, primaryKey, text } from "drizzle-orm/pg-core";

/* Invariant: Every change that can show in the status of a piece of work raises `changed` in its own transaction. `looked` is the
 * number that Paws looked at last, so the work is due for a look while it is behind. Nothing decides from either. */
export const statusChange = pgTable(
  "status_change",
  {
    /* Why: No foreign key. The number is raised as the transaction commits, where it may not wait for the lock of the work. */
    itemId: text("item_id").primaryKey(),
    changed: bigint({ mode: "number" }).notNull(),
    looked: bigint({ mode: "number" }).notNull().default(0),
  },
  (table) => [
    index("status_change_due")
      .on(table.itemId)
      .where(sql`changed > looked`),
  ],
);

/* Invariant: What one place outside of Paws got last. It holds no words, only whether the next status is another one. */
export const statusSent = pgTable(
  "status_sent",
  {
    itemId: text("item_id").notNull(),
    place: text().notNull(),
    /* Invariant: Of the whole status, and of what goes out at once when it changes. Null until a place took the first one. */
    checksum: text(),
    urgent: text(),
    /* Invariant: The number of `status_change` that it was sent with. A newer status has a higher one. */
    number: bigint({ mode: "number" }).notNull().default(0),
    sentAt: bigint("sent_at", { mode: "number" }),
    /* Invariant: A send had no clear answer, so an old status can still arrive late. The last status then goes out twice. */
    unclear: boolean().notNull().default(false),
  },
  (table) => [primaryKey({ columns: [table.itemId, table.place] })],
);
