import { sql } from "drizzle-orm";
import { bigint, date, pgTable, text, unique, uniqueIndex } from "drizzle-orm/pg-core";
import { runner } from "./runners";
import { workspaceUser } from "./workspace";

export const runnerPrice = pgTable("runner_price", {
  runnerId: text("runner_id")
    .primaryKey()
    .references(() => runner.id),
  monthlyMicros: bigint("monthly_micros", { mode: "bigint" }).notNull(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  updatedBy: text("updated_by").references(() => workspaceUser.id),
});

export const infraCostDay = pgTable("infra_cost_day", {
  day: date().primaryKey(),
});

export const infraCost = pgTable(
  "infra_cost",
  {
    day: date()
      .notNull()
      .references(() => infraCostDay.day),
    kind: text({ enum: ["runner", "issue_vm"] }).notNull(),
    sourceId: text("source_id").notNull(),
    provider: text(),
    itemId: text("item_id"),
    ownerUserId: text("owner_user_id"),
    linearProjectId: text("linear_project_id"),
    linearProjectName: text("linear_project_name"),
    repository: text(),
    seconds: bigint({ mode: "bigint" }).notNull(),
    amountMicros: bigint("amount_micros", { mode: "bigint" }).notNull(),
    currency: text({ enum: ["USD"] })
      .default("USD")
      .notNull(),
  },
  (table) => [
    unique().on(table.day, table.kind, table.sourceId, table.itemId),
    uniqueIndex("infra_cost_unused")
      .on(table.day, table.kind, table.sourceId)
      .where(sql`${table.itemId} IS NULL`),
  ],
);
