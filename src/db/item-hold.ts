import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { type Q, type Db, type Steps } from "./db";
import { jsonText, jsonValue, parsedJson } from "./json-text";
import { ulid } from "./ulid";

export type ItemHoldReason =
  | "blocked"
  | "project"
  | "reconciling"
  | "snapshot"
  | "cap"
  | "slot"
  | "workspace"
  | "overlap";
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
};

const FINISHED = new Set(["completed", "merged", "cancelled"]);
export type ItemHoldChange = { itemId: string; held: ItemHold | null };

export function* listItemHoldsSteps(q: Q) {
  const { itemHold } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        itemId: itemHold.itemId,
        reason: itemHold.reason,
        blockers: jsonText(q, itemHold.blockers),
        files: jsonText(q, itemHold.files),
      })
      .from(itemHold)
      .where(isNotNull(itemHold.reason))
      .orderBy(asc(itemHold.itemId)),
  );
  return rows.map(({ files, ...row }): ItemHold => {
    const paths = JSON.parse(files) as string[];
    return {
      itemId: row.itemId,
      reason: row.reason as ItemHoldReason,
      blockers: JSON.parse(row.blockers) as string[],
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

function* lockItemHoldsSteps(q: Q): Steps<void> {
  yield* q.exec(
    q.orm
      .select({ lock: sql`pg_advisory_xact_lock(hashtextextended(${"item-hold"}, 0))` })
      .from(sql`(SELECT 1) AS lock_scope`),
  );
}

export function* saveItemHoldsSteps(q: Q, holds: readonly ItemHold[], now = Date.now()) {
  const { itemHold, workItem } = q.t;
  yield* lockItemHoldsSteps(q);
  const before = new Map((yield* listItemHoldsSteps(q)).map((hold) => [hold.itemId, hold]));
  const ages = yield* listOverlapHoldAgesSteps(q);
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
          .set({ reason: null, blockers: jsonValue(q, []), files: jsonValue(q, []) })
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
      old?.reason !== hold.reason || JSON.stringify(old.blockers) !== JSON.stringify(hold.blockers);
    const same = !moved && JSON.stringify(old!.files ?? []) === JSON.stringify(files);
    if (moved) yield* openHoldIntervalSteps(q, hold, now);
    if (same && (since === null || ages.has(hold.itemId))) continue;
    const values = {
      reason: hold.reason,
      blockers: jsonValue(q, hold.blockers),
      files: jsonValue(q, files),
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

function* openHoldIntervalSteps(q: Q, hold: ItemHold, now: number): Steps<void> {
  yield* closeHoldIntervalSteps(q, hold.itemId, now);
  yield* q.exec(
    q.orm.insert(q.t.itemHoldInterval).values({
      id: ulid(),
      itemId: hold.itemId,
      reason: hold.reason,
      blockers: jsonValue(q, hold.blockers.slice(0, MAX_BLOCKERS)),
      files: jsonValue(q, (hold.files ?? []).slice(0, MAX_FILES)),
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
    blockers: parsedJson<string[]>(q, row.blockers),
    files: parsedJson<string[]>(q, row.files),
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

export type PinnedHold = {
  runnerId: string;
  runner: string;
  identifier: string;
  since: number;
  blocked: { identifier: string; since: number }[];
};

export function* pinnedHoldsSteps(q: Q): Steps<PinnedHold[]> {
  const { itemHold, itemHoldInterval: i, runner, runnerWork, workItem } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        itemId: workItem.id,
        identifier: workItem.linearIdentifier,
        reason: itemHold.reason,
        blockers: jsonText(q, itemHold.blockers),
        since: i.startedAt,
        runnerId: runnerWork.runnerId,
      })
      .from(itemHold)
      .innerJoin(workItem, eq(workItem.id, itemHold.itemId))
      .leftJoin(runnerWork, eq(runnerWork.runId, workItem.currentRunId))
      .leftJoin(i, and(eq(i.itemId, itemHold.itemId), isNull(i.endedAt)))
      .where(and(isNotNull(itemHold.reason), eq(workItem.state, "queued"))),
  );
  const holds = rows.map((row) => ({
    ...row,
    since: Number(row.since ?? 0),
    blockers: JSON.parse(row.blockers) as string[],
  }));
  const slots = holds.filter((hold) => hold.reason === "slot");
  if (slots.length === 0) return [];
  const runners = yield* q.all(q.orm.select({ id: runner.id, name: runner.name }).from(runner));
  const intervals = yield* q.all(
    q.orm
      .select({ itemId: i.itemId, reason: i.reason, startedAt: i.startedAt, endedAt: i.endedAt })
      .from(i)
      .where(
        inArray(
          i.itemId,
          slots.map((hold) => hold.itemId),
        ),
      )
      .orderBy(desc(i.startedAt)),
  );
  return slots.flatMap((hold) => {
    const named = /run pinned to (.+?)(?:;|$)/.exec(hold.blockers[0] ?? "")?.[1];
    const pinned = runners.find((r) => (named ? r.name === named : r.id === hold.runnerId));
    if (!pinned) return [];
    let since = hold.since;
    for (const interval of intervals.filter((row) => row.itemId === hold.itemId))
      if (interval.reason === "slot" && (interval.endedAt ?? since) >= since)
        since = Math.min(since, Number(interval.startedAt));
      else if (Number(interval.startedAt) < since) break;
    const blocked = holds
      .filter((other) => other !== hold && other.blockers.includes(hold.identifier))
      .map((other) => ({ identifier: other.identifier, since: other.since }));
    return [
      { runnerId: pinned.id, runner: pinned.name, identifier: hold.identifier, since, blocked },
    ];
  });
}
