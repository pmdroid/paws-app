import { workAt } from "./work-at";
import { itemOwnerScopeRowSteps } from "./runner-eligibility";
import { and, asc, eq, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import { jsonField } from "./json-text";
import { itemStateSinceSql } from "./item-state-since";
import { isAt, QUEUE_WAITS, WAIT_REASONS, type WaitReason } from "../core";
import type { Q, Steps } from "./db";
import type { waitRecord } from "./schema-pg";
import { stepPlacesSteps } from "./work-place";

export type WaitRecord = typeof waitRecord.$inferSelect;

export function waitingForRetry(waits: readonly WaitRecord[], runId: string | null, now: number) {
  return waits.some(
    (row) =>
      row.deadlineAt !== null &&
      row.deadlineAt > now &&
      (row.reason === "push_outage" ||
        (row.reason === "usage_pause" && row.detail.runId === runId)),
  );
}

type Wait = Pick<WaitRecord, "itemId" | "reason"> & { line?: string | null } & Partial<
    Pick<WaitRecord, "since" | "detail" | "questionId" | "lookAt" | "deadlineAt" | "atDeadline">
  >;

export function* recordWaitSteps(
  q: Q,
  wait: Wait,
  now: number,
  queueMs?: number,
): Steps<WaitRecord> {
  const { workItem: item, waitRecord: w } = q.t;
  const mine = eq(item.id, wait.itemId);
  // Why: A query that waits for the lock still reads the step as it was before. So the work is read after that.
  yield* q.one(q.orm.select({ id: item.id }).from(item).where(mine).for("update"));
  const owner = yield* q.one(
    q.orm
      .select({
        state: item.state,
        at: workAt(q, item),
        createdAt: item.createdAt,
        enteredAt: itemStateSinceSql(q),
      })
      .from(item)
      .where(mine),
  );
  if (!owner) throw new Error("Missing item for wait");
  const step = (yield* stepPlacesSteps(q, [wait.itemId])).get(wait.itemId)?.step ?? null;
  const rule = WAIT_REASONS[wait.reason];
  /* Invariant: Empty for a wait that the step says itself. Nobody may show it then. */
  const line = wait.line ?? rule.line ?? "";

  const clock = wait.reason === "item_clock";
  const lookAt = wait.lookAt === undefined ? (clock ? null : now + rule.lookAfter) : wait.lookAt;
  const queue =
    queueMs && isAt(owner, "slot") && "onQueueDeadline" in rule ? rule.onQueueDeadline : null;
  const start = Math.max(
    owner.enteredAt ?? owner.createdAt,
    Number(wait.detail?.until ?? -Infinity),
  );
  const deadlineAt =
    queue && queueMs
      ? Math.max(start + queueMs, Number(wait.detail?.renewedUntil ?? -Infinity))
      : wait.deadlineAt === undefined
        ? rule.deadlineAfter === null
          ? null
          : (wait.since ?? now) + rule.deadlineAfter
        : wait.deadlineAt;
  const detail =
    deadlineAt === null
      ? (wait.detail ?? {})
      : { ...wait.detail, durationMs: queueMs ?? Math.max(1, deadlineAt - (wait.since ?? now)) };
  const [row] = yield* q.all(
    q.orm
      .insert(w)
      .values({
        ...wait,
        itemState: owner.state,
        step,
        line,
        detail,
        since: wait.since ?? now,
        lookAt,
        deadlineAt,
        atDeadline: queue ?? wait.atDeadline ?? rule.atDeadline,
      })
      .onConflictDoUpdate({
        target: [w.itemId, w.reason],
        set: {
          line,
          ...(queue ? { deadlineAt, atDeadline: queue } : {}),
          detail: queue
            ? detail
            : sql`CASE WHEN ${w.deadlineAt} IS NULL THEN excluded.detail ELSE excluded.detail || jsonb_build_object('durationMs', ${w.detail}->'durationMs') END`,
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
      .where(or(lte(w.lookAt, now), lte(w.deadlineAt, now)))
      .orderBy(asc(w.deadlineAt), asc(w.itemId)),
  );
}

export function* clearWaitSteps(
  q: Q,
  itemId: string,
  reason: WaitReason | null,
  now: number,
  keepCi = false,
) {
  const { waitRecord: w, question } = q.t;
  const rows = yield* q.all(
    q.orm
      .delete(w)
      .where(
        and(
          eq(w.itemId, itemId),
          reason === null ? undefined : eq(w.reason, reason),
          keepCi ? ne(w.reason, "ci") : undefined,
        ),
      )
      .returning(),
  );
  for (const { questionId } of rows) {
    if (!questionId) continue;
    const anchor = yield* q.one(
      q.orm.select({ id: question.itemId }).from(question).where(eq(question.id, questionId)),
    );
    if (anchor?.id !== itemId) continue;
    yield* q.exec(q.orm.update(w).set({ questionId: null }).where(eq(w.questionId, questionId)));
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

export function schedulerWaitFilter(q: Q) {
  const w = q.t.waitRecord;
  return and(inArray(w.reason, QUEUE_WAITS), eq(jsonField(w.detail, "scheduler"), "true"));
}

export function* syncWaitsSteps(q: Q, waits: readonly Wait[], now: number, queueMs: number) {
  const w = q.t.waitRecord;
  const before = yield* q.all(
    q.orm.select().from(w).where(schedulerWaitFilter(q)).orderBy(asc(w.itemId)),
  );
  const kept = new Map(waits.map((wait) => [wait.itemId, wait.reason]));
  for (const row of before) {
    if (kept.get(row.itemId) !== row.reason) yield* clearWaitSteps(q, row.itemId, row.reason, now);
  }
  const existing = new Map(before.map((row) => [row.itemId, row]));
  const after: WaitRecord[] = [];
  for (const wait of waits) {
    const old = existing.get(wait.itemId);
    const detail = {
      scheduler: true,
      ...wait.detail,
      ...(old?.detail.renewedUntil ? { renewedUntil: old.detail.renewedUntil } : {}),
      ...(wait.reason === "blocked" ? {} : { durationMs: queueMs }),
    };
    if (old?.reason === wait.reason && old.line === wait.line && Bun.deepEquals(old.detail, detail))
      after.push(old);
    else after.push(yield* recordWaitSteps(q, { ...wait, detail }, now, queueMs));
  }
  return { before, after };
}

export function* updateWaitSteps(
  q: Q,
  row: WaitRecord,
  patch: Partial<
    Pick<WaitRecord, "detail" | "since" | "questionId" | "lookAt" | "deadlineAt" | "atDeadline">
  >,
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

export function* sameWaitScopeSteps(q: Q, a: WaitRecord, b: WaitRecord) {
  if (a.reason !== b.reason || !a.detail.repository || a.detail.repository !== b.detail.repository)
    return false;
  const left = yield* itemOwnerScopeRowSteps(q, a.itemId);
  const right = yield* itemOwnerScopeRowSteps(q, b.itemId);
  const owner = left?.ownerUserId ?? left?.startedBy;
  return (
    !!left?.workspaceId &&
    !!owner &&
    left.workspaceId === right?.workspaceId &&
    owner === (right.ownerUserId ?? right.startedBy)
  );
}

export function* sharedWaitQuestionSteps(q: Q, wait: WaitRecord) {
  const owner = yield* itemOwnerScopeRowSteps(q, wait.itemId);
  const user = owner?.ownerUserId ?? owner?.startedBy;
  if (!owner?.workspaceId || !user) return null;
  const { waitRecord: w, workspace, question } = q.t;
  yield* q.one(
    q.orm
      .select({ id: workspace.id })
      .from(workspace)
      .where(eq(workspace.id, owner.workspaceId))
      .for("update"),
  );
  const rows = yield* q.all(
    q.orm
      .select({ anchor: w, id: question.id })
      .from(w)
      .innerJoin(question, and(eq(question.id, w.questionId), eq(question.itemId, w.itemId)))
      .where(
        and(eq(w.reason, wait.reason), eq(question.status, "open"), isNull(question.cancelledAt)),
      ),
  );
  for (const row of rows) if (yield* sameWaitScopeSteps(q, wait, row.anchor)) return row.id;
  return null;
}
