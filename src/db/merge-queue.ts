import { isAtSql, workAt } from "./work-at";
import { aliasedTable, and, asc, desc, eq, inArray, lt, max, ne, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { isAt, JOB_KIND } from "../core";
import { type Q, type Steps, type Db } from "./db";
import { jsonField } from "./json-text";

export type MergeQueuePosition = {
  itemId: string;
  repository: string;
  lane: string;
  laneName: string | null;
  position: number;
  total: number;
  readyAt: number;
  aheadItemId: string | null;
  busy: boolean;
  nextItemId: string | null;
};

/* Invariant: Work keeps its turn in the queue while Closeout looks at its change again. */
const HOLDING = ["delivery", "closeout"] as const;

type JoinMergeQueue = { itemId: string; repository: string; lane?: string; now: number };

export function* joinMergeQueueSteps(q: Q, input: JoinMergeQueue) {
  yield* q.exec(
    q.orm
      .insert(q.t.mergeQueueEntry)
      .values({
        itemId: input.itemId,
        repository: input.repository.toLowerCase(),
        lane: input.lane ?? "",
        readyAt: input.now,
      })
      .onConflictDoNothing(),
  );
}

export async function joinMergeQueue(store: Db, input: JoinMergeQueue): Promise<void> {
  await store.run((q) => joinMergeQueueSteps(q, input));
}

export function* leaveMergeQueueSteps(q: Q, itemId: string) {
  yield* q.exec(q.orm.delete(q.t.mergeQueueEntry).where(eq(q.t.mergeQueueEntry.itemId, itemId)));
}

export async function leaveMergeQueue(store: Db, itemId: string): Promise<void> {
  await store.run((q) => leaveMergeQueueSteps(q, itemId));
}

export function* inMergeQueueSteps(q: Q, itemId: string) {
  const { mergeQueueEntry, workItem } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(mergeQueueEntry)
      .innerJoin(workItem, eq(workItem.id, mergeQueueEntry.itemId))
      .where(
        and(
          eq(mergeQueueEntry.itemId, itemId),
          isAtSql(q, workItem, ...HOLDING),
          eq(workItem.cancelRequested, 0),
        ),
      ),
  );
  return row !== undefined;
}

/* Invariant: Whether this event found the work at its merge. Work that Closeout only looked at again was still there. */
export function leftMergeSql(q: Q, event: Record<"id" | "itemId", AnyPgColumn>): SQL {
  const prior = aliasedTable(q.t.workItemEvent, "prior");
  const before = q.orm
    .select({
      merging: sql`(${prior.event} = 'closeout_accepted'
        OR (${prior.event} = 'lease_expired' AND ${prior.fromStep} IN ('pull_request', 'merge')))`,
    })
    .from(prior)
    .where(
      and(
        eq(prior.itemId, event.itemId),
        lt(prior.id, event.id),
        ne(prior.event, "reverify_requested"),
      ),
    )
    .orderBy(desc(prior.id))
    .limit(1);
  return sql`coalesce((${before}), false)`;
}

export function* restartedFromMergeQueueSteps(q: Q, itemId: string) {
  const { workItemEvent } = q.t;
  const restart = aliasedTable(workItemEvent, "r");
  const latestRestart = q.orm
    .select({ id: max(restart.id) })
    .from(restart)
    .where(and(eq(restart.itemId, itemId), eq(restart.kind, "restart")));
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(workItemEvent)
      .where(and(eq(workItemEvent.id, sql`(${latestRestart})`), leftMergeSql(q, workItemEvent))),
  );
  return row !== undefined;
}

export async function restartedFromMergeQueue(store: Db, itemId: string): Promise<boolean> {
  return store.run((q) => restartedFromMergeQueueSteps(q, itemId));
}

export function* keepMergeQueuePlaceSteps(q: Q, itemId: string) {
  const { mergeQueueEntry } = q.t;
  yield* q.exec(
    q.orm.update(mergeQueueEntry).set({ kept: 1 }).where(eq(mergeQueueEntry.itemId, itemId)),
  );
}

export function* releaseMergeQueuePlaceSteps(q: Q, itemId: string) {
  const { mergeQueueEntry } = q.t;
  yield* q.exec(
    q.orm
      .delete(mergeQueueEntry)
      .where(and(eq(mergeQueueEntry.itemId, itemId), eq(mergeQueueEntry.kept, 0))),
  );
}

export function* returnToMergeQueueSteps(q: Q, itemId: string) {
  const { mergeQueueEntry } = q.t;
  yield* releaseMergeQueuePlaceSteps(q, itemId);
  yield* q.exec(
    q.orm.update(mergeQueueEntry).set({ kept: 0 }).where(eq(mergeQueueEntry.itemId, itemId)),
  );
}

type MergeHeld = (q: Q, itemId: string) => Steps<boolean>;

export function* listMergeQueuesSteps(q: Q, held?: MergeHeld) {
  const { mergeQueueEntry, workItem } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        itemId: mergeQueueEntry.itemId,
        repository: mergeQueueEntry.repository,
        lane: mergeQueueEntry.lane,
        readyAt: mergeQueueEntry.readyAt,
        projectName: sql<
          string | null
        >`CASE WHEN ${workItem.projectId} = ${mergeQueueEntry.lane} OR ${mergeQueueEntry.lane} LIKE ${workItem.projectId} || ':%' THEN ${workItem.projectName} END`,
        state: workItem.state,
        at: workAt(q),
      })
      .from(mergeQueueEntry)
      .innerJoin(workItem, eq(workItem.id, mergeQueueEntry.itemId))
      .where(and(isAtSql(q, workItem, ...HOLDING), eq(workItem.cancelRequested, 0)))
      .orderBy(
        asc(mergeQueueEntry.repository),
        asc(mergeQueueEntry.lane),
        asc(mergeQueueEntry.readyAt),
        asc(mergeQueueEntry.id),
      ),
  );
  const byLane = new Map<string, typeof rows>();
  for (const row of rows) {
    if (held && (yield* held(q, row.itemId))) continue;
    const key = `${row.repository}\0${row.lane}`;
    byLane.set(key, [...(byLane.get(key) ?? []), row]);
  }
  return [...byLane.values()].flatMap((queue) =>
    queue.map(({ state, at, projectName: _, ...row }, index): MergeQueuePosition => ({
      ...row,
      laneName:
        row.lane === ""
          ? null
          : (queue.find((entry) => entry.projectName !== null)?.projectName ?? null),
      position: index + 1,
      total: queue.length,
      aheadItemId: queue[index - 1]?.itemId ?? null,
      busy: !isAt({ state, at }, "delivery"),
      nextItemId:
        queue.slice(0, index).findLast((ahead) => isAt(ahead, "delivery"))?.itemId ?? null,
    })),
  );
}

/* Why: Every lane of every queue, each in merge order. A task `held` says may not merge yet, such
 * as one waiting for its Linear dependencies, keeps its row and its `ready_at` but takes no
 * place, so it blocks nobody and returns to its place once released.
 */
export async function listMergeQueues(store: Db): Promise<MergeQueuePosition[]> {
  return store.run((q) => listMergeQueuesSteps(q));
}

export function* mergeQueuePositionSteps(
  q: Q,
  itemId: string,
  held?: MergeHeld,
): Steps<MergeQueuePosition | null> {
  return (yield* listMergeQueuesSteps(q, held)).find((entry) => entry.itemId === itemId) ?? null;
}

export async function mergeQueuePosition(
  store: Db,
  itemId: string,
): Promise<MergeQueuePosition | null> {
  return store.run((q) => mergeQueuePositionSteps(q, itemId));
}

export function* wakeMergesBehindSteps(q: Q, now: number) {
  const { job } = q.t;
  const least = sql`LEAST`;
  yield* q.exec(
    q.orm
      .update(job)
      .set({ runAt: sql`${least}(${job.runAt}, ${now})` })
      .where(
        and(
          eq(job.queue, JOB_KIND.merge),
          eq(job.status, "pending"),
          inArray(
            jsonField(job.payload, "itemId"),
            q.orm
              .select({ id: q.t.waitRecord.itemId })
              .from(q.t.waitRecord)
              .where(
                inArray(q.t.waitRecord.reason, ["ahead", "dependencies", "stopped_dependency"]),
              ),
          ),
        ),
      ),
  );
}

export async function wakeMergesBehind(store: Db, now: number): Promise<void> {
  await store.run((q) => wakeMergesBehindSteps(q, now));
}

export function* mergeQueueReadyTimesSteps(q: Q) {
  const { mergeQueueEntry } = q.t;
  return yield* q.all(
    q.orm
      .select({ itemId: mergeQueueEntry.itemId, readyAt: mergeQueueEntry.readyAt })
      .from(mergeQueueEntry),
  );
}
