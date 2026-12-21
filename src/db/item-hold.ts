import { itemKeySql } from "./item-key";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { type Q, type Db, type Steps } from "./db";
import { jsonField, jsonText } from "./json-text";
import { JOB_KIND, ulid } from "../core";

export type ItemHoldReason =
  | "blocked"
  | "project"
  | "reconciling"
  | "snapshot"
  | "cap"
  | "slot"
  | "workspace"
  | "overlap"
  | "paused";
/**
 * `blockers` names the blocking issues, or for `overlap` the item it waits for to merge. `files`
 * is set only for `overlap`: the conflict-prone files both items change.
 */
export type ItemHold = {
  itemId: string;
  reason: ItemHoldReason;
  blockers: string[];
  files?: string[];
  start?: true;
  overlapBlockerId?: string;
  pinnedRunnerId?: string;
};

const FINISHED = new Set(["completed", "merged", "cancelled"]);
export type ItemHoldChange = { itemId: string; held: ItemHold | null };

export function* listItemHoldsSteps(q: Q, includeBlockerId = false) {
  const { itemHold } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        itemId: itemHold.itemId,
        reason: itemHold.reason,
        blockers: jsonText(itemHold.blockers),
        files: jsonText(itemHold.files),
      })
      .from(itemHold)
      .where(isNotNull(itemHold.reason))
      .orderBy(asc(itemHold.itemId)),
  );
  return rows.map(({ files, ...row }): ItemHold => {
    const paths = JSON.parse(files) as string[];
    const blockers = JSON.parse(row.blockers) as string[];
    const blockerId = row.reason === "overlap" ? blockers.splice(1)[0] : undefined;
    return {
      itemId: row.itemId,
      reason: row.reason as ItemHoldReason,
      blockers,
      ...(includeBlockerId && blockerId ? { overlapBlockerId: blockerId } : {}),
      ...(paths.length ? { files: paths } : {}),
    };
  });
}

export async function listItemHolds(store: Db): Promise<ItemHold[]> {
  return store.run((q) => listItemHoldsSteps(q));
}

export function* listOverlapHoldAgesSteps(q: Q) {
  const { itemHold } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ itemId: itemHold.itemId, since: itemHold.overlapSince })
      .from(itemHold)
      .where(isNotNull(itemHold.overlapSince)),
  );
  return new Map(rows.map((row) => [row.itemId, row.since!]));
}

export async function listOverlapHoldAges(store: Db): Promise<Map<string, number>> {
  return store.run((q) => listOverlapHoldAgesSteps(q));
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

export function* pinnedHoldsSteps(q: Q) {
  const { itemHold } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        itemId: itemHold.itemId,
        runnerId: itemHold.pinnedRunnerId,
        since: itemHold.pinnedSince,
      })
      .from(itemHold)
      .where(isNotNull(itemHold.pinnedRunnerId)),
  );
  return new Map(rows.map((row) => [row.itemId, row]));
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

export function* saveItemHoldsSteps(q: Q, holds: readonly ItemHold[], now = Date.now()) {
  const { itemHold, workItem } = q.t;
  yield* lockItemHoldsSteps(q);
  const before = new Map((yield* listItemHoldsSteps(q, true)).map((hold) => [hold.itemId, hold]));
  const ages = yield* listOverlapHoldAgesSteps(q);
  const pins = yield* pinnedHoldsSteps(q);
  const kept = new Set(holds.map((hold) => hold.itemId));
  const changes: ItemHoldChange[] = [];
  const finished = new Set(
    ages.size
      ? (yield* q.all(
          q.orm
            .select({ id: workItem.id, state: workItem.state })
            .from(itemHold)
            .innerJoin(workItem, eq(workItem.id, itemHold.itemId)),
        ))
          .filter((row) => FINISHED.has(row.state))
          .map((row) => row.id)
      : [],
  );
  for (const itemId of new Set([...before.keys(), ...ages.keys()])) {
    if (kept.has(itemId)) continue;
    if (ages.has(itemId) && !finished.has(itemId)) {
      if (!before.has(itemId)) continue;
      yield* q.exec(
        q.orm
          .update(itemHold)
          .set({
            reason: null,
            blockers: [],
            files: [],
            pinnedRunnerId: null,
            pinnedSince: null,
          })
          .where(eq(itemHold.itemId, itemId)),
      );
    } else yield* q.exec(q.orm.delete(itemHold).where(eq(itemHold.itemId, itemId)));
    if (!before.has(itemId)) continue;
    yield* closeHoldIntervalSteps(q, itemId, now);
    changes.push({ itemId, held: null });
  }
  for (const hold of holds) {
    const files = hold.files ?? [];
    const old = before.get(hold.itemId);
    const since = hold.reason === "overlap" ? (ages.get(hold.itemId) ?? now) : null;
    const moved =
      old?.reason !== hold.reason ||
      old.overlapBlockerId !== hold.overlapBlockerId ||
      JSON.stringify(old.blockers) !== JSON.stringify(hold.blockers);
    const same = !moved && JSON.stringify(old!.files ?? []) === JSON.stringify(files);
    if (moved) yield* openHoldIntervalSteps(q, hold, now);
    const pin = hold.pinnedRunnerId ?? null;
    const pinned = pins.get(hold.itemId);
    const repinned = (pinned?.runnerId ?? null) !== pin;
    if (same && !repinned && (since === null || ages.has(hold.itemId))) continue;
    const values = {
      reason: hold.reason,
      blockers: storedBlockers(hold),
      files: files,
      pinnedRunnerId: pin,
      pinnedSince: pin === null ? null : repinned ? now : pinned!.since,
      ...(since === null ? {} : { overlapSince: since }),
    };
    yield* q.exec(
      q.orm
        .insert(itemHold)
        .values({ itemId: hold.itemId, ...values })
        .onConflictDoUpdate({ target: itemHold.itemId, set: values }),
    );
    if (!same) changes.push({ itemId: hold.itemId, held: hold });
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

export type PinnedRunnerBacklog = {
  runnerId: string;
  runnerName: string;
  pinned: number;
  front: { itemId: string; identifier: string; since: number };
  behind: number;
};

export function* pinnedRunnerBacklogsSteps(q: Q): Steps<PinnedRunnerBacklog[]> {
  const { itemHold, queuePosition, runner, workItem } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        itemId: itemHold.itemId,
        identifier: itemKeySql(workItem),
        runnerId: itemHold.pinnedRunnerId,
        runnerName: runner.name,
        since: itemHold.pinnedSince,
        position: queuePosition.position,
      })
      .from(itemHold)
      .innerJoin(workItem, eq(workItem.id, itemHold.itemId))
      .leftJoin(runner, eq(runner.id, itemHold.pinnedRunnerId))
      .leftJoin(queuePosition, eq(queuePosition.itemId, itemHold.itemId))
      .where(
        and(
          isNotNull(itemHold.pinnedRunnerId),
          isNotNull(itemHold.reason),
          eq(workItem.state, "queued"),
        ),
      )
      .orderBy(asc(queuePosition.position), asc(itemHold.pinnedSince), asc(itemHold.itemId)),
  );
  if (rows.length === 0) return [];
  const [{ waiting }] = (yield* q.all(q.orm.select({ waiting: count() }).from(queuePosition))) as [
    { waiting: number },
  ];
  const backlogs = new Map<string, PinnedRunnerBacklog>();
  for (const row of rows) {
    const found = backlogs.get(row.runnerId!);
    if (found) found.pinned += 1;
    else
      backlogs.set(row.runnerId!, {
        runnerId: row.runnerId!,
        runnerName: row.runnerName ?? row.runnerId!,
        pinned: 1,
        front: { itemId: row.itemId, identifier: row.identifier, since: row.since! },
        behind: row.position === null ? 0 : waiting - row.position,
      });
  }
  return [...backlogs.values()];
}

const MAX_BLOCKERS = 10;
const MAX_FILES = 20;

function* closeHoldIntervalSteps(q: Q, itemId: string, now: number): Steps<void> {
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

export type HoldInterval = {
  id: string;
  itemId: string;
  reason: ItemHoldReason;
  blockers: string[];
  files: string[];
  startedAt: number;
  endedAt: number;
  open: boolean;
};

export function* currentItemSlotWaitSteps(q: Q, itemId: string) {
  const { itemHoldInterval: i, workItem: w } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ blockers: i.blockers, since: i.startedAt })
      .from(i)
      .innerJoin(w, eq(w.id, i.itemId))
      .where(
        and(eq(i.itemId, itemId), isNull(i.endedAt), eq(i.reason, "slot"), eq(w.state, "queued")),
      ),
  );
  const line = (row?.blockers as string[] | undefined)?.[0];
  return row && line ? { line, since: row.since } : null;
}

export function* itemStartWaitSteps(
  q: Q,
  itemId: string,
): Steps<{ line: string | null; since: number | null } | null> {
  const { itemHoldInterval: i, schedulerAdmission: a, workItem: w } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        state: w.state,
        reason: i.reason,
        blockers: i.blockers,
        since: i.startedAt,
        admitted: a.itemId,
      })
      .from(w)
      .leftJoin(i, and(eq(i.itemId, w.id), isNull(i.endedAt)))
      .leftJoin(a, eq(a.itemId, w.id))
      .where(eq(w.id, itemId))
      .orderBy(desc(i.startedAt))
      .limit(1),
  );
  if (!row || row.state !== "queued") return null;
  if (row.reason === null) return row.admitted === null ? { line: null, since: null } : null;
  const line = (row.blockers as string[] | null)?.[0];
  return {
    line: (row.reason === "slot" || row.reason === "paused") && line ? line : null,
    since: row.since,
  };
}

export function* holdIntervalsSteps(
  q: Q,
  window: { repository?: string; itemIds?: readonly string[]; from: number; to: number },
): Steps<HoldInterval[]> {
  const { itemHoldInterval: i, workItemRepository: r } = q.t;
  const [owner, repo] = window.repository?.split("/") ?? [];
  const rows = yield* q.all(
    q.orm
      .select({ row: i })
      .from(i)
      .leftJoin(r, eq(r.itemId, i.itemId))
      .where(
        and(
          lt(i.startedAt, window.to),
          or(isNull(i.endedAt), gt(i.endedAt, window.from)),
          window.itemIds === undefined ? undefined : inArray(i.itemId, [...window.itemIds]),
          window.repository === undefined
            ? undefined
            : and(eq(r.owner, owner ?? ""), eq(r.repo, repo ?? "")),
        ),
      )
      .orderBy(asc(i.startedAt), asc(i.id)),
  );
  return rows.map(({ row }) => ({
    ...row,
    open: row.endedAt === null,
    reason: row.reason as ItemHoldReason,
    blockers: (row.blockers as string[]).slice(0, row.reason === "overlap" ? 1 : undefined),
    files: row.files as string[],
    startedAt: Math.max(row.startedAt, window.from),
    endedAt: Math.min(row.endedAt ?? window.to, window.to),
  }));
}

export function* pruneHoldIntervalsSteps(q: Q, before: number): Steps<number> {
  const { itemHoldInterval: i } = q.t;
  const deleted = yield* q.all(
    q.orm.delete(i).where(lt(i.endedAt, before)).returning({ id: i.id }),
  );
  return deleted.length;
}
