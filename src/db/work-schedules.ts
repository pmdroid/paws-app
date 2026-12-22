import { and, eq } from "drizzle-orm";
import type { Q, Steps } from "./db";
import type { workSchedule as workScheduleTable } from "./schema-pg";

type Row = typeof workScheduleTable.$inferSelect;
export type WorkScheduleRecord = Row;

export type InsertWorkSchedule = Omit<WorkScheduleRecord, "state" | "failureReason">;

export function* insertWorkScheduleSteps(
  q: Q,
  input: InsertWorkSchedule,
): Steps<WorkScheduleRecord> {
  const row = yield* q.one(
    q.orm
      .insert(q.t.workSchedule)
      .values({ ...input, state: "active", failureReason: null })
      .returning(),
  );
  return row!;
}

export function* workScheduleSteps(
  q: Q,
  id: string,
  lock = false,
): Steps<WorkScheduleRecord | null> {
  const query = q.orm.select().from(q.t.workSchedule).where(eq(q.t.workSchedule.id, id));
  const row = yield* q.one(lock ? query.for("update") : query);
  return row ?? null;
}

export function* workSchedulesForUserSteps(
  q: Q,
  workspaceId: string,
  userId: string,
): Steps<WorkScheduleRecord[]> {
  const table = q.t.workSchedule;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(table)
      .where(and(eq(table.workspaceId, workspaceId), eq(table.userId, userId)))
      .orderBy(table.id),
  );
  return rows;
}

export function* updateWorkScheduleSteps(
  q: Q,
  id: string,
  patch: Partial<Pick<Row, "state" | "nextOccurrence" | "failureReason">>,
): Steps<WorkScheduleRecord | null> {
  const row = yield* q.one(
    q.orm.update(q.t.workSchedule).set(patch).where(eq(q.t.workSchedule.id, id)).returning(),
  );
  return row ?? null;
}
