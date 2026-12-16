import { and, asc, eq, inArray, ne } from "drizzle-orm";
import { type Q, type Db } from "./db";
import { getWorkItemSteps } from "./items";

type CiRerunSource = "automatic" | "agent" | "infrastructure";

export type CiRerun = {
  itemId: string;
  head: string;
  source?: CiRerunSource;
  agentTurnVersion?: number;
  runIds: number[];
  reason: string;
  at: number;
};

type Attempt = Pick<CiRerun, "runIds" | "at" | "reason" | "agentTurnVersion">;
type Row = Q["t"]["ciRerun"]["$inferSelect"];

function attempts(row: Row): Attempt[] {
  const saved = row.runIds as number[] | { attempts: Attempt[] };
  return Array.isArray(saved)
    ? [
        {
          runIds: saved,
          at: row.at,
          reason: row.reason,
          ...(row.agentTurnVersion === null ? {} : { agentTurnVersion: row.agentTurnVersion }),
        },
      ]
    : saved.attempts;
}

function* rowsForHead(q: Q, itemId: string, head: string) {
  const { ciRerun } = q.t;
  return yield* q.all(
    q.orm
      .select()
      .from(ciRerun)
      .where(and(eq(ciRerun.itemId, itemId), eq(ciRerun.headSha, head))),
  );
}

export function* hasCiRerunSteps(
  q: Q,
  itemId: string,
  head: string,
  source: CiRerunSource = "automatic",
  agentTurnVersion?: number,
) {
  return (yield* rowsForHead(q, itemId, head))
    .filter((row) => row.source === source)
    .flatMap(attempts)
    .some(
      (attempt) =>
        attempt.runIds.length > 0 &&
        (agentTurnVersion === undefined || attempt.agentTurnVersion === agentTurnVersion),
    );
}

export function* ciRerunLimitReachedSteps(
  q: Q,
  itemId: string,
  head: string,
  source: CiRerunSource,
  limit?: number,
) {
  const rows = yield* rowsForHead(q, itemId, head);
  const shared = (each: CiRerunSource) => limit !== undefined && each !== "infrastructure";
  const used = rows
    .filter((row) => row.source === source || (shared(source) && shared(row.source)))
    .flatMap(attempts);
  return used.length >= (limit ?? 1) || used.some((entry) => entry.runIds.length === 0);
}

export async function claimCiRerun(store: Db, rerun: CiRerun, limit?: number) {
  const { itemId, head, source = "automatic", ...attempt } = rerun;
  return store.transaction(function* (q) {
    if (!(yield* getWorkItemSteps(q, itemId, true))) return false;
    if (yield* ciRerunLimitReachedSteps(q, itemId, head, source, limit)) return false;
    const row = (yield* rowsForHead(q, itemId, head)).find((entry) => entry.source === source);
    if (!row) return yield* recordCiRerunSteps(q, rerun);
    yield* saveAttemptsSteps(q, row, [...attempts(row), attempt]);
    return true;
  });
}

export function* recordCiRerunSteps(q: Q, rerun: CiRerun) {
  const { ciRerun } = q.t;
  const inserted = yield* q.all(
    q.orm
      .insert(ciRerun)
      .values({
        itemId: rerun.itemId,
        headSha: rerun.head,
        source: rerun.source,
        agentTurnVersion: rerun.agentTurnVersion,
        runIds: rerun.runIds,
        reason: rerun.reason,
        at: rerun.at,
      })
      .onConflictDoNothing({ target: [ciRerun.itemId, ciRerun.headSha, ciRerun.source] })
      .returning({ itemId: ciRerun.itemId }),
  );
  return inserted.length === 1;
}

export async function recordCiRerun(store: Db, rerun: CiRerun): Promise<boolean> {
  return store.run((q) => recordCiRerunSteps(q, rerun));
}

export function* finishCiRerunSteps(
  q: Q,
  { itemId, head, source = "automatic" }: Pick<CiRerun, "itemId" | "head" | "source">,
  runIds: number[],
) {
  if (!(yield* getWorkItemSteps(q, itemId, true))) return;
  const row = (yield* rowsForHead(q, itemId, head)).find((entry) => entry.source === source);
  if (!row) return;
  const saved = attempts(row);
  const pending = saved.at(-1);
  if (!pending || pending.runIds.length > 0) return;
  if (runIds.length > 0) pending.runIds = runIds;
  else saved.pop();
  yield* saveAttemptsSteps(q, row, saved);
}

function* saveAttemptsSteps(q: Q, row: Row, saved: Attempt[]) {
  const { ciRerun } = q.t;
  const key = and(
    eq(ciRerun.itemId, row.itemId),
    eq(ciRerun.headSha, row.headSha),
    eq(ciRerun.source, row.source),
  );
  if (saved.length > 0)
    yield* q.exec(
      q.orm
        .update(ciRerun)
        .set({ runIds: saved.length === 1 ? saved[0]!.runIds : { attempts: saved } })
        .where(key),
    );
  else yield* q.exec(q.orm.delete(ciRerun).where(key));
}

export function* listCiRerunsSteps(q: Q, itemId: string) {
  return (yield* listCiRerunsForItemsSteps(q, [itemId])).get(itemId) ?? [];
}

export function* listCiRerunsForItemsSteps(q: Q, itemIds: readonly string[]) {
  const { ciRerun } = q.t;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(ciRerun)
      .where(and(inArray(ciRerun.itemId, [...itemIds]), ne(ciRerun.runIds, [])))
      .orderBy(asc(ciRerun.at), asc(ciRerun.headSha), asc(ciRerun.source)),
  );
  const reruns = rows
    .flatMap((row): CiRerun[] =>
      attempts(row)
        .filter((attempt) => attempt.runIds.length > 0)
        .map((attempt) => ({
          itemId: row.itemId,
          head: row.headSha,
          source: row.source,
          ...attempt,
        })),
    )
    .sort((a, b) => a.at - b.at);
  return Map.groupBy(reruns, (rerun) => rerun.itemId);
}

export async function listCiReruns(store: Db, itemId: string): Promise<CiRerun[]> {
  return store.run((q) => listCiRerunsSteps(q, itemId));
}
