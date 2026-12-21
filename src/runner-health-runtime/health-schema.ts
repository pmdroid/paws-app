import { sqliteTable, text } from "drizzle-orm/sqlite-core";

export const healthExecution = sqliteTable("health_execution", {
  id: text("id").primaryKey(),
  commandId: text("command_id").notNull().unique(),
  payload: text("payload").notNull(),
  phase: text("phase").notNull(),
  result: text("result"),
});
