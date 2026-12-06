import { bigint, pgTable, primaryKey, text } from "drizzle-orm/pg-core";
import { runner } from "./runners";

export const runnerPackageState = pgTable(
  "runner_package_state",
  {
    runnerId: text("runner_id")
      .notNull()
      .references(() => runner.id),
    name: text().notNull(),
    state: text().notNull(),
    version: text(),
    error: text(),
    reportedAt: bigint("reported_at", { mode: "number" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.runnerId, table.name] })],
);
