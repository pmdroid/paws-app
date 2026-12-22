import { bigint, check, index, pgTable, text } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { workspace, workspaceUser } from "./workspace";

export const workTemplate = pgTable(
  "work_template",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    userId: text("user_id")
      .notNull()
      .references(() => workspaceUser.id),
    name: text().notNull(),
    title: text().notNull(),
    brief: text().notNull(),
    acceptanceCriteria: text("acceptance_criteria"),
    repository: text(),
    mode: text().notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [
    index("work_template_owner").on(table.workspaceId, table.userId),
    check("work_template_mode", sql`mode IN ('code', 'answer', 'artifact', 'plan')`),
  ],
);
