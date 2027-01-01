import { sql } from "drizzle-orm";
import { check, bigint, date, pgTable, text, unique, uniqueIndex } from "drizzle-orm/pg-core";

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
    check("infra_cost_kind", sql`${table.kind} IN ('runner', 'issue_vm')`),
    check("infra_cost_currency", sql`${table.currency} IN ('USD')`),
  ],
);
