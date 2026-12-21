import { aliasedTable, and, asc, desc, eq, inArray, lt, max, ne, sql } from "drizzle-orm";
import { JOB_KIND } from "../core";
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
  notifiedPosition: number | null;
};

const HOLDING = ["merge_queue", "verifying"];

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
          inArray(workItem.state, HOLDING),
          eq(workItem.cancelRequested, 0),
        ),
      ),
  );
  return row !== undefined;
}

export async function inMergeQueue(store: Db, itemId: string): Promise<boolean> {
  return store.run((q) => inMergeQueueSteps(q, itemId));
}

export function* restartedFromMergeQueueSteps(q: Q, itemId: string) {
  const { workItemEvent } = q.t;
  const restart = aliasedTable(workItemEvent, "r");
  const prior = aliasedTable(workItemEvent, "p");
  const latestRestart = q.orm
    .select({ id: max(restart.id) })
    .from(restart)
    .where(and(eq(restart.itemId, itemId), eq(restart.kind, "restart")));
  const enteredVerifyingFrom = q.orm
    .select({ fromState: prior.fromState })
    .from(prior)
    .where(
      and(
        eq(prior.itemId, itemId),
        lt(prior.id, workItemEvent.id),
        eq(prior.toState, "verifying"),
        ne(prior.fromState, "verifying"),
      ),
    )
    .orderBy(desc(prior.id))
    .limit(1);
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(workItemEvent)
      .where(
        and(
          eq(workItemEvent.id, sql`(${latestRestart})`),
          sql`(${workItemEvent.fromState} = 'merge_queue' OR (${workItemEvent.fromState} = 'verifying'
            AND (${enteredVerifyingFrom}) = 'merge_queue'))`,
        ),
      ),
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

export async function returnToMergeQueue(store: Db, itemId: string): Promise<void> {
  await store.run((q) => returnToMergeQueueSteps(q, itemId));
}

export function* markMergeQueueNotifiedSteps(q: Q, itemId: string, position: number) {
  const { mergeQueueEntry } = q.t;
  yield* q.exec(
    q.orm
      .update(mergeQueueEntry)
      .set({ notifiedPosition: position })
      .where(eq(mergeQueueEntry.itemId, itemId)),
  );
}

export async function markMergeQueueNotified(
  store: Db,
  itemId: string,
  position: number,
): Promise<void> {
  await store.run((q) => markMergeQueueNotifiedSteps(q, itemId, position));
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
        >`CASE WHEN ${workItem.linearProjectId} = ${mergeQueueEntry.lane} OR ${mergeQueueEntry.lane} LIKE ${workItem.linearProjectId} || ':%' THEN ${workItem.linearProjectName} END`,
        notifiedPosition: mergeQueueEntry.notifiedPosition,
        state: workItem.state,
      })
      .from(mergeQueueEntry)
      .innerJoin(workItem, eq(workItem.id, mergeQueueEntry.itemId))
      .where(and(inArray(workItem.state, HOLDING), eq(workItem.cancelRequested, 0)))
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
    queue.map(({ state, projectName: _, ...row }, index): MergeQueuePosition => ({
      ...row,
      laneName:
        row.lane === ""
          ? null
          : (queue.find((entry) => entry.projectName !== null)?.projectName ?? null),
      position: index + 1,
      total: queue.length,
      aheadItemId: queue[index - 1]?.itemId ?? null,
      busy: state !== "merge_queue",
      nextItemId:
        queue.slice(0, index).findLast((ahead) => ahead.state === "merge_queue")?.itemId ?? null,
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
          inArray(jsonField(job.payload, "mergeWait", "reason"), ["ahead", "dependencies"]),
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
