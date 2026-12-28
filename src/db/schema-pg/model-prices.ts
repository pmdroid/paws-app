import { bigint, boolean, pgTable, primaryKey, text } from "drizzle-orm/pg-core";
import type { InferenceProtocol } from "../../core";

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

/* Why: The models each inference provider lists, with its own prices. The same model can cost
 * differently at its maker, so these never mix with models_dev_price.
 */
export const inferenceModel = pgTable(
  "inference_model",
  {
    provider: text().notNull(),
    model: text().notNull(),
    label: text().notNull(),
    contextTokens: bigint("context_tokens", { mode: "number" }),
    tools: boolean().notNull(),
    protocols: text().array().$type<InferenceProtocol[]>().notNull(),
    // Invariant: Micro-USD per million tokens. Null means the provider names no fixed price.
    inputMicros: bigint("input_micros", { mode: "number" }),
    cachedReadMicros: bigint("cached_read_micros", { mode: "number" }),
    cachedWriteMicros: bigint("cached_write_micros", { mode: "number" }),
    outputMicros: bigint("output_micros", { mode: "number" }),
    listed: boolean().notNull(),
    fetchedAt: bigint("fetched_at", { mode: "number" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.provider, table.model] })],
);
