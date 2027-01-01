import { bigint, check, index, integer, pgTable, text } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { workItem } from "./items";
import { workspace, workspaceUser } from "./workspace";

export const WORK_SCHEDULE_STATES = ["active", "paused", "ended"] as const;
export type WorkScheduleState = (typeof WORK_SCHEDULE_STATES)[number];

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
    weekday: integer().notNull(),
    state: text({ enum: WORK_SCHEDULE_STATES }).notNull(),
    nextOccurrence: bigint("next_occurrence", { mode: "number" }),
    failureReason: text("failure_reason"),
  },
  (table) => [
    index("work_schedule_owner").on(table.workspaceId, table.userId),
    check("work_schedule_frequency", sql`frequency IN ('daily', 'weekly')`),
    check("work_schedule_state", sql`state IN ('active', 'paused', 'ended')`),
  ],
);
