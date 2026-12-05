import { bigint, pgTable, primaryKey, text } from "drizzle-orm/pg-core";
import { workspace } from "./workspace";

export const modelPrice = pgTable(
  "model_price",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    agent: text().notNull(),
    model: text().notNull(),
    inputMicros: bigint("input_micros", { mode: "number" }).notNull(),
    cachedReadMicros: bigint("cached_read_micros", { mode: "number" }).notNull(),
    cachedWriteMicros: bigint("cached_write_micros", { mode: "number" }),
    outputMicros: bigint("output_micros", { mode: "number" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.agent, table.model] })],
);
