import { bigint, pgTable, primaryKey, text } from "drizzle-orm/pg-core";
import { workItem } from "./items";
import { jsonb } from "./types";

/* Invariant: What a check of a plugin said about exactly these inputs. `binding` is the hash of `key`, which names the
 * commit, the policy, the check and its settings.
 */
export const verifyReceipt = pgTable(
  "verify_receipt",
  {
    itemId: text("item_id")
      .notNull()
      .references(() => workItem.id),
    binding: text().notNull(),
    key: text().notNull(),
    verdict: jsonb().notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.itemId, table.binding] })],
);
