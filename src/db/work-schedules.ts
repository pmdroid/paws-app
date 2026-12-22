import { and, eq } from "drizzle-orm";
import type { TaskMode } from "../core";
import type { Q, Steps } from "./db";
import type { workSchedule as workScheduleTable } from "./schema-pg";

export const WORK_SCHEDULE_FREQUENCIES = ["daily", "weekly"] as const;
export type WorkScheduleFrequency = (typeof WORK_SCHEDULE_FREQUENCIES)[number];

export const WORK_SCHEDULE_STATES = ["active", "paused", "ended"] as const;
export type WorkScheduleState = (typeof WORK_SCHEDULE_STATES)[number];

/** The saved brief an occurrence starts from, independent of later changes to its source. */
export type WorkScheduleSnapshot = {
  title: string;
  brief: string;
  acceptanceCriteria: string | null;
  repository: string | null;
  mode: TaskMode;
};

export type WorkScheduleRecord = {
  id: string;
  workspaceId: string;
  userId: string;
  sourceItemId: string;
  sourceVersion: number;
  snapshot: WorkScheduleSnapshot;
  frequency: WorkScheduleFrequency;
  localTime: string;
  timeZone: string;
  weekday: number;
  state: WorkScheduleState;
  nextDueAt: number | null;
  failureReason: string | null;
  createdAt: number;
  updatedAt: number;
};

function scheduleRecordOf(row: typeof workScheduleTable.$inferSelect): WorkScheduleRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    userId: row.userId,
    sourceItemId: row.sourceItemId,
    sourceVersion: row.sourceVersion,
    snapshot: row.snapshot as WorkScheduleSnapshot,
    frequency: row.frequency as WorkScheduleFrequency,
    localTime: row.localTime,
    timeZone: row.timeZone,
    weekday: row.weekday,
    state: row.state as WorkScheduleState,
    nextDueAt: row.nextDueAt,
    failureReason: row.failureReason,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function* insertWorkScheduleSteps(
  q: Q,
  input: {
    id: string;
    workspaceId: string;
    userId: string;
    sourceItemId: string;
    sourceVersion: number;
    snapshot: WorkScheduleSnapshot;
    frequency: WorkScheduleFrequency;
    localTime: string;
    timeZone: string;
    weekday: number;
    nextDueAt: number;
    now: number;
  },
): Steps<WorkScheduleRecord> {
  const { workSchedule } = q.t;
  const row = yield* q.one(
    q.orm
      .insert(workSchedule)
      .values({
        id: input.id,
        workspaceId: input.workspaceId,
        userId: input.userId,
        sourceItemId: input.sourceItemId,
        sourceVersion: input.sourceVersion,
        snapshot: input.snapshot,
        frequency: input.frequency,
        localTime: input.localTime,
        timeZone: input.timeZone,
        weekday: input.weekday,
        state: "active",
        nextDueAt: input.nextDueAt,
        createdAt: input.now,
        updatedAt: input.now,
      })
      .returning(),
  );
  return scheduleRecordOf(row!);
}

export function* workScheduleSteps(
  q: Q,
  id: string,
  lock = false,
): Steps<WorkScheduleRecord | null> {
  const { workSchedule } = q.t;
  const query = q.orm.select().from(workSchedule).where(eq(workSchedule.id, id));
  const row = yield* q.one(lock ? query.for("update") : query);
  return row ? scheduleRecordOf(row) : null;
}

export function* workSchedulesForUserSteps(
  q: Q,
  workspaceId: string,
  userId: string,
): Steps<WorkScheduleRecord[]> {
  const { workSchedule } = q.t;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(workSchedule)
      .where(and(eq(workSchedule.workspaceId, workspaceId), eq(workSchedule.userId, userId)))
      .orderBy(workSchedule.createdAt, workSchedule.id),
  );
  return rows.map(scheduleRecordOf);
}

export function* updateWorkScheduleSteps(
  q: Q,
  id: string,
  patch: {
    state?: WorkScheduleState;
    nextDueAt?: number | null;
    failureReason?: string | null;
    updatedAt: number;
  },
): Steps<WorkScheduleRecord | null> {
  const { workSchedule } = q.t;
  const row = yield* q.one(
    q.orm
      .update(workSchedule)
      .set({
        ...(patch.state !== undefined ? { state: patch.state } : {}),
        ...(patch.nextDueAt !== undefined ? { nextDueAt: patch.nextDueAt } : {}),
        ...(patch.failureReason !== undefined ? { failureReason: patch.failureReason } : {}),
        updatedAt: patch.updatedAt,
      })
      .where(eq(workSchedule.id, id))
      .returning(),
  );
  return row ? scheduleRecordOf(row) : null;
}
