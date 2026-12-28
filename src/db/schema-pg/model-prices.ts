import { bigint, pgTable, primaryKey, text } from "drizzle-orm/pg-core";

/* Why: Token prices that Paws read from models.dev for the models agents reported, so a turn
 * whose agent reported no cost can still be estimated. Nobody edits them.
 */
export const modelsDevPrice = pgTable(
  "models_dev_price",
  {
    agent: text().notNull(),
    model: text().notNull(),
    inputMicros: bigint("input_micros", { mode: "number" }).notNull(),
    cachedReadMicros: bigint("cached_read_micros", { mode: "number" }).notNull(),
    cachedWriteMicros: bigint("cached_write_micros", { mode: "number" }),
    outputMicros: bigint("output_micros", { mode: "number" }).notNull(),
    fetchedAt: bigint("fetched_at", { mode: "number" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.agent, table.model] })],
);
