import { and, asc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { HOLD_REASONS, WAIT_REASONS, type WaitReason, type WorkItemState } from "../core";
import type { Q, Steps } from "./db";
import type { waitRecord } from "./schema-pg";

export type WaitRecord = typeof waitRecord.$inferSelect;
type Wait = Pick<WaitRecord, "itemId" | "reason"> &
  Partial<Pick<WaitRecord, "line" | "detail" | "lookAt" | "deadlineAt" | "atDeadline">>;

export function* recordWaitSteps(q: Q, wait: Wait, now: number): Steps<WaitRecord> {
  const { workItem: item, waitRecord: w } = q.t;
  const owner = yield* q.one(
    q.orm.select({ state: item.state }).from(item).where(eq(item.id, wait.itemId)).for("update"),
  );
  if (!owner) throw new Error("Missing item for wait");
  const rule = WAIT_REASONS[wait.reason];
  const line = wait.line ?? rule.line;
  const detail = wait.detail ?? {};
  const clock = wait.reason === "queue_clock" || wait.reason === "item_clock";
  const lookAt = wait.lookAt === undefined ? (clock ? null : now + rule.lookAfter) : wait.lookAt;
  const deadlineAt =
    wait.deadlineAt === undefined
      ? rule.deadlineAfter === null
        ? null
        : now + rule.deadlineAfter
      : wait.deadlineAt;
  const [row] = yield* q.all(
    q.orm
      .insert(w)
      .values({
        ...wait,
        itemState: owner.state as WorkItemState,
        line,
        detail,
        since: now,
        lookAt,
        deadlineAt,
        atDeadline: wait.atDeadline ?? rule.atDeadline,
      })
      .onConflictDoUpdate({
        target: [w.itemId, w.reason],
        set: {
          line,
          detail,
          ...(clock
            ? {
                since: sql`CASE WHEN ${w.detail} IS DISTINCT FROM excluded.detail THEN excluded.since ELSE ${w.since} END`,
              }
            : {}),
        },
      })
      .returning(),
  );
  return row!;
}

export function* listWaitsSteps(q: Q, ids?: readonly string[]) {
  const w = q.t.waitRecord;
  return yield* q.all(
    q.orm
      .select()
      .from(w)
      .where(ids && inArray(w.itemId, [...ids]))
      .orderBy(asc(w.since), asc(w.reason)),
  );
}

export function* dueWaitsSteps(q: Q, now: number) {
  const w = q.t.waitRecord;
  return yield* q.all(
    q.orm
      .select()
      .from(w)
      .where(or(lte(w.lookAt, now), and(isNull(w.questionId), lte(w.deadlineAt, now))))
      .orderBy(asc(w.deadlineAt), asc(w.itemId)),
  );
}

export function* clearWaitSteps(q: Q, itemId: string, reason: WaitReason | null, now: number) {
  const { waitRecord: w, question } = q.t;
  const rows = yield* q.all(
    q.orm
      .delete(w)
      .where(and(eq(w.itemId, itemId), reason === null ? undefined : eq(w.reason, reason)))
      .returning(),
  );
  for (const { questionId } of rows) {
    if (!questionId) continue;
    if (
      yield* q.one(
        q.orm.select({ id: w.itemId }).from(w).where(eq(w.questionId, questionId)).limit(1),
      )
    )
      continue;
    yield* q.exec(
      q.orm
        .update(question)
        .set({ cancelledAt: now })
        .where(
          and(
            eq(question.id, questionId),
            eq(question.status, "open"),
            isNull(question.cancelledAt),
          ),
        ),
    );
  }
  return rows;
}

export function* syncWaitsSteps(q: Q, waits: readonly Wait[], now: number) {
  const w = q.t.waitRecord;
  const before = yield* q.all(
    q.orm
      .select()
      .from(w)
      .where(inArray(w.reason, [...HOLD_REASONS]))
      .orderBy(asc(w.itemId)),
  );
  const kept = new Map(waits.map((wait) => [wait.itemId, wait.reason]));
  for (const row of before) {
    if (kept.get(row.itemId) !== row.reason) yield* clearWaitSteps(q, row.itemId, row.reason, now);
  }
  const after: WaitRecord[] = [];
  for (const wait of waits) after.push(yield* recordWaitSteps(q, wait, now));
  return { before, after };
}

export function* updateWaitSteps(
  q: Q,
  row: WaitRecord,
  patch: Partial<Pick<WaitRecord, "questionId" | "lookAt" | "deadlineAt" | "atDeadline">>,
) {
  const w = q.t.waitRecord;
  yield* q.exec(
    q.orm
      .update(w)
      .set(patch)
      .where(and(eq(w.itemId, row.itemId), eq(w.reason, row.reason), eq(w.since, row.since))),
  );
}

export function* questionWaitsSteps(q: Q, id: string) {
  const w = q.t.waitRecord;
  return yield* q.all(q.orm.select().from(w).where(eq(w.questionId, id)).for("update"));
}
