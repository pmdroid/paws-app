import { bigint, check, index, pgTable, primaryKey, text } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { run, workItem } from "./items";

export const runConnectionRead = pgTable(
  "run_connection_read",
  {
    runId: text("run_id")
      .notNull()
      .references(() => run.id, { onDelete: "cascade" }),
    readRunId: text("read_run_id").notNull(),
    itemId: text("item_id")
      .notNull()
      .references(() => workItem.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id").notNull(),
    memberId: text("member_id").notNull(),
    destination: text().notNull(),
    grantId: text("grant_id").notNull(),
    connectionId: text("connection_id").notNull(),
    operation: text().notNull(),
    resource: text().notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({
      name: "run_connection_read_pk",
      columns: [
        table.runId,
        table.readRunId,
        table.destination,
        table.grantId,
        table.operation,
        table.resource,
      ],
    }),
    index("run_connection_read_item").on(table.itemId),
    check("run_connection_read_destination", sql`destination IN ('planning','code')`),
  ],
);
