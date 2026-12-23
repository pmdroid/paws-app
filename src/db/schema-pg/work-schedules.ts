import { bigint, check, index, integer, pgTable, text } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { workItem } from "./items";
import { workspace, workspaceUser } from "./workspace";

/** A saved local recurrence of a proposed brief. Occurrences only save proposals to start. */
export const workSchedule = pgTable(
  "work_schedule",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    userId: text("user_id")
      .notNull()
      .references(() => workspaceUser.id),
    sourceItemId: text("source_item_id")
      .notNull()
      .references(() => workItem.id),
    title: text().notNull(),
    brief: text().notNull(),
    acceptanceCriteria: text("acceptance_criteria"),
    repository: text(),
    mode: text().notNull(),
    frequency: text().notNull(),
    localTime: text("local_time").notNull(),
    timeZone: text("time_zone").notNull(),
    /** Local weekday of a weekly schedule, Sunday = 0. */
    weekday: integer().notNull(),
    state: text().notNull(),
    nextOccurrence: bigint("next_occurrence", { mode: "number" }),
    failureReason: text("failure_reason"),
  },
  (table) => [
    index("work_schedule_owner").on(table.workspaceId, table.userId),
    check("work_schedule_frequency", sql`frequency IN ('daily', 'weekly')`),
    check("work_schedule_state", sql`state IN ('active', 'paused', 'ended')`),
  ],
);
