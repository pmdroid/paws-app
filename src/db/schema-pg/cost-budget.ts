import { bigint, boolean, integer, pgTable, primaryKey, text } from "drizzle-orm/pg-core";
import { workspace, workspaceUser } from "./workspace";

export const costBudget = pgTable("cost_budget", {
  workspaceId: text("workspace_id")
    .primaryKey()
    .references(() => workspace.id),
  monthlyMicros: bigint("monthly_micros", { mode: "number" }),
  updatedBy: text("updated_by").references(() => workspaceUser.id),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
});

export const costBudgetLevel = pgTable(
  "cost_budget_level",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    month: text().notNull(),
    level: integer().notNull(),
    raisedAt: bigint("raised_at", { mode: "number" }).notNull(),
    reached: boolean().notNull(),
    detail: text().notNull(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.month, table.level] })],
);
