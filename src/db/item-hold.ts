import { itemKeySql } from "./item-key";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  notInArray,
  sql,
  type AnyColumn,
} from "drizzle-orm";
import { type Q, type Db, type Steps } from "./db";
import { jsonField } from "./json-text";
import { schedulerWaitFilter, syncWaitsSteps } from "./wait-record";
import {
  DEFAULT_QUEUE_START_TIMEOUT_HOURS,
  SLOT_WAITS,
  HOLD_REASONS,
  holdLine,
  JOB_KIND,
  OWNER_CAP_WAIT,
  slotWait,
  ulid,
  type SlotWait,
  type WorkItemState,
  TERMINAL_WORK_ITEM_STATES,
} from "../core";

export type ItemHoldReason = (typeof HOLD_REASONS)[number];
export type ItemHold = {
  itemId: string;
  reason: ItemHoldReason;
  blockers: string[];
  files?: string[];
  start?: true;
  overlapBlockerId?: string;
  queueReason?: (typeof SLOT_WAITS)[number];
  until?: number;
  slot?: SlotWait;
};

const FINISHED: ReadonlySet<WorkItemState> = new Set(TERMINAL_WORK_ITEM_STATES);
export type ItemHoldChange = { itemId: string; held: ItemHold | null };

export function* listItemHoldsSteps(q: Q) {
  const { waitRecord: r } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ itemId: r.itemId, reason: r.reason, detail: r.detail })
      .from(r)
      .where(and(schedulerWaitFilter(q), inArray(r.reason, [...HOLD_REASONS, ...SLOT_WAITS])))
      .orderBy(asc(r.itemId)),
  );
  return rows.map(({ itemId, reason, detail }): ItemHold => {
    const { blockers = [], files } = detail as Pick<ItemHold, "blockers" | "files">;
    return {
      itemId,
      reason: (detail.hold ?? reason) as ItemHoldReason,
      blockers,
      ...(files?.length ? { files } : {}),
    };
  });
}

export async function listItemHolds(store: Db): Promise<ItemHold[]> {
  return store.run((q) => listItemHoldsSteps(q));
}

function oldestOverlaps(q: Q) {
  const { itemHoldInterval: i, workItem: w } = q.t;
  return q.orm
    .selectDistinctOn([i.itemId], { id: i.id, itemId: i.itemId, since: i.startedAt })
    .from(i)
    .innerJoin(w, eq(w.id, i.itemId))
    .where(and(eq(i.reason, "overlap"), notInArray(w.state, [...FINISHED])))
    .orderBy(i.itemId, i.startedAt, i.id);
}

export function* listOverlapHoldAgesSteps(q: Q) {
  const rows = yield* q.all(oldestOverlaps(q));
  return new Map(rows.map(({ itemId, since }) => [itemId, since]));
}

export function* stuckOverlapHoldersSteps(q: Q, before: number) {
  const { itemHoldInterval: i, workItem: w, run: r, closeoutProgress: c, workItemEvent: e } = q.t;
  return yield* q.all(
    q.orm
      .select({
        id: w.id,
        name: itemKeySql(w),
        since: sql<number>`min(greatest(${i.startedAt}, ${r.updatedAt},
        (select max(${e.at}) from ${e} where ${e.itemId} = ${w.id}),
        (select max(${c.updatedAt}) from ${c} where ${c.itemId} = ${w.id})))`.mapWith(Number),
      })
      .from(i)
      .innerJoin(w, eq(w.id, sql`${i.blockers}->>1`))
      .leftJoin(r, eq(r.id, w.currentRunId))
      .where(
        and(
          eq(i.reason, "overlap"),
          isNull(i.endedAt),
          lt(i.startedAt, before),
          notInArray(w.state, [...FINISHED]),
        ),
      )
      .groupBy(w.id),
  );
}

function* lockItemHoldsSteps(q: Q): Steps<void> {
  yield* q.exec(
    q.orm
      .select({ lock: sql`pg_advisory_xact_lock(hashtextextended(${"item-hold"}, 0))` })
      .from(sql`(SELECT 1) AS lock_scope`),
  );
}

export function* usageLimitWaitsSteps(q: Q) {
  const { job, workItem } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        itemId: workItem.id,
        agent: jsonField(job.payload, "usageLimitAgent"),
        until: jsonField(job.payload, "usageLimitUntil"),
      })
      .from(job)
      .innerJoin(workItem, eq(workItem.id, jsonField(job.payload, "itemId")))
      .where(
        and(
          eq(job.queue, JOB_KIND.resume),
          eq(job.status, "pending"),
          isNotNull(jsonField(job.payload, "usageLimitAgent")),
          eq(workItem.state, "queued"),
          eq(workItem.cancelRequested, 0),
        ),
      )
      .orderBy(asc(workItem.id)),
  );
  return rows.map((row) => ({
    itemId: row.itemId,
    agent: row.agent!,
    until: row.until === null ? null : Number(row.until),
  }));
}

export type QueueHold = {
  itemId: string;
  reason:
    | "project_limit"
    | "runner_setup"
    | "sign_in"
    | "policy_outage"
    | "code_host_missing"
    | "admission_failed";
  line: string;
  detail?: { repository: string };
};

export function* saveItemHoldsSteps(
  q: Q,
  holds: readonly ItemHold[],
  now = Date.now(),
  extra: QueueHold[] = [],
  hours = DEFAULT_QUEUE_START_TIMEOUT_HOURS,
) {
  yield* lockItemHoldsSteps(q);
  const requested = new Map(holds.map((hold) => [hold.itemId, hold]));
  const waits = [...requested.values()].map((hold) => {
    const { itemId, reason, queueReason, ...detail } = hold;
    return {
      itemId,
      reason: queueReason ?? reason,
      line: holdLine(hold),
      detail: queueReason ? { ...detail, hold: reason } : detail,
    };
  });
  const { before, after } = yield* syncWaitsSteps(q, [...waits, ...extra], now, hours * 3_600_000);
  const previous = new Map(before.map((wait) => [wait.itemId, wait]));
  const changes: ItemHoldChange[] = [];
  for (const { itemId, detail } of before) {
    if (requested.has(itemId) || !detail.blockers) continue;
    yield* closeHoldIntervalSteps(q, itemId, now);
    changes.push({ itemId, held: null });
  }
  for (const { itemId, line, reason } of after) {
    const hold = requested.get(itemId);
    if (!hold) continue;
    const old = previous.get(itemId);
    const moved =
      old?.reason !== reason ||
      old.detail.overlapBlockerId !== hold.overlapBlockerId ||
      JSON.stringify(old.detail.blockers) !== JSON.stringify(hold.blockers);
    if (moved) yield* openHoldIntervalSteps(q, hold, now);
    if (
      moved ||
      old?.line !== line ||
      JSON.stringify(old.detail.files ?? []) !== JSON.stringify(hold.files ?? [])
    )
      changes.push({ itemId: hold.itemId, held: hold });
  }
  return changes;
}

export async function saveItemHolds(
  store: Db,
  holds: readonly ItemHold[],
  now?: number,
): Promise<ItemHoldChange[]> {
  return store.transaction((q) => saveItemHoldsSteps(q, holds, now));
}

const MAX_BLOCKERS = 10;
const MAX_FILES = 20;

export function* closeHoldIntervalSteps(q: Q, itemId: string, now: number): Steps<void> {
  const { itemHoldInterval: i } = q.t;
  yield* q.exec(
    q.orm
      .update(i)
      .set({ endedAt: now })
      .where(and(eq(i.itemId, itemId), isNull(i.endedAt))),
  );
}

function storedBlockers(hold: ItemHold): string[] {
  return hold.overlapBlockerId ? [...hold.blockers, hold.overlapBlockerId] : hold.blockers;
}

function* openHoldIntervalSteps(q: Q, hold: ItemHold, now: number): Steps<void> {
  yield* closeHoldIntervalSteps(q, hold.itemId, now);
  yield* q.exec(
    q.orm.insert(q.t.itemHoldInterval).values({
      id: ulid(),
      itemId: hold.itemId,
      reason: hold.reason,
      blockers: storedBlockers(hold).slice(0, MAX_BLOCKERS),
      files: (hold.files ?? []).slice(0, MAX_FILES),
      startedAt: now,
    }),
  );
}

const waitOf = (q: Q, itemId: AnyColumn) =>
  and(eq(q.t.waitRecord.itemId, itemId), schedulerWaitFilter(q));

export function* currentItemQueueWaitSteps(q: Q, itemId: string) {
  const { itemHoldInterval: i, waitRecord: r, workItem: w } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        reason: i.reason,
        blockers: i.blockers,
        since: i.startedAt,
        detail: r.detail,
      })
      .from(i)
      .innerJoin(w, eq(w.id, i.itemId))
      .leftJoin(r, waitOf(q, i.itemId))
      .where(
        and(
          eq(i.itemId, itemId),
          isNull(i.endedAt),
          inArray(i.reason, ["slot", "cap"]),
          eq(w.state, "queued"),
        ),
      ),
  );
  if (row?.reason === "cap")
    return { line: OWNER_CAP_WAIT, slot: undefined, since: row.since, capped: true };
  const line = (row?.blockers as string[] | undefined)?.[0];
  return row && line
    ? { line, slot: slotWait(row.detail?.slot), since: row.since, capped: false }
    : null;
}

export function* itemStartWaitSteps(
  q: Q,
  itemId: string,
): Steps<{ line: string | null; slot?: SlotWait; since: number | null } | null> {
  const { itemHoldInterval: i, schedulerAdmission: a, waitRecord: r, workItem: w } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        state: w.state,
        reason: i.reason,
        blockers: i.blockers,
        since: i.startedAt,
        admitted: a.itemId,
        detail: r.detail,
      })
      .from(w)
      .leftJoin(i, and(eq(i.itemId, w.id), isNull(i.endedAt)))
      .leftJoin(a, eq(a.itemId, w.id))
      .leftJoin(r, waitOf(q, w.id))
      .where(eq(w.id, itemId))
      .orderBy(desc(i.startedAt))
      .limit(1),
  );
  if (!row || row.state !== "queued") return null;
  if (row.reason === null) return row.admitted === null ? { line: null, since: null } : null;
  const line = (row.blockers as string[] | null)?.[0];
  return {
    line: (row.reason === "slot" || row.reason === "paused") && line ? line : null,
    slot: slotWait(row.detail?.slot),
    since: row.since,
  };
}

export function* pruneHoldIntervalsSteps(q: Q, before: number): Steps<number> {
  const { itemHoldInterval: i } = q.t;
  const oldest = oldestOverlaps(q).as("oldest");
  const deleted = yield* q.all(
    q.orm
      .delete(i)
      .where(
        and(lt(i.endedAt, before), notInArray(i.id, q.orm.select({ id: oldest.id }).from(oldest))),
      )
      .returning({ id: i.id }),
  );
  return deleted.length;
}
