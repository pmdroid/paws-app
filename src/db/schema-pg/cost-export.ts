import { sql } from "drizzle-orm";
import { check, bigint, date, index, integer, pgTable, text } from "drizzle-orm/pg-core";
import { workspace } from "./workspace";

export const costExportRun = pgTable(
  "cost_export_run",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    trigger: text({ enum: ["schedule", "manual"] }).notNull(),
    fromDay: date("from_day").notNull(),
    toDay: date("to_day").notNull(),
    startedAt: bigint("started_at", { mode: "number" }).notNull(),
    finishedAt: bigint("finished_at", { mode: "number" }),
    status: text({ enum: ["running", "ok", "failed"] }).notNull(),
    error: text(),
    files: integer().notNull().default(0),
    rows: bigint({ mode: "number" }).notNull().default(0),
  },
  (table) => [
    index("cost_export_run_recent").on(table.workspaceId, table.startedAt, table.id),
    check("cost_export_run_trigger", sql`${table.trigger} IN ('schedule', 'manual')`),
    check("cost_export_run_status", sql`${table.status} IN ('running', 'ok', 'failed')`),
  ],
);
