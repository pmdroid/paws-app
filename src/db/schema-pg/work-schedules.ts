import { bigint, check, index, integer, pgTable, text } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { jsonb } from "./types";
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
    /** The member whose brief is repeated; each occurrence is rechecked against this membership. */
    userId: text("user_id")
      .notNull()
      .references(() => workspaceUser.id),
    sourceItemId: text("source_item_id")
      .notNull()
      .references(() => workItem.id),
    sourceVersion: bigint("source_version", { mode: "number" }).notNull(),
    /** The brief as it was when scheduled, so later edits to the source do not change repeats. */
    snapshot: jsonb().notNull(),
    frequency: text().notNull(),
    localTime: text("local_time").notNull(),
    timeZone: text("time_zone").notNull(),
    /** Local weekday of a weekly schedule, Sunday = 0. */
    weekday: integer().notNull(),
    state: text().notNull(),
    /** The next local occurrence in epoch milliseconds, when active. */
    nextDueAt: bigint("next_due_at", { mode: "number" }),
    /** Why the latest occurrence saved nothing, cleared by the next saved occurrence. */
    failureReason: text("failure_reason"),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [
    index("work_schedule_owner").on(table.workspaceId, table.userId),
    check("work_schedule_frequency", sql`frequency IN ('daily', 'weekly')`),
    check("work_schedule_state", sql`state IN ('active', 'paused', 'ended')`),
    check("work_schedule_weekday", sql`weekday BETWEEN 0 AND 6`),
    check("work_schedule_local_time", sql`local_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'`),
    check("work_schedule_next_due", sql`(state = 'active') = (next_due_at IS NOT NULL)`),
  ],
);
