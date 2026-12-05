import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { type Q, type Db } from "./db";

type CiRerunSource = "automatic" | "agent";

export type CiRerun = {
  itemId: string;
  head: string;
  source?: CiRerunSource;
  agentTurnVersion?: number;
  runIds: number[];
  reason: string;
  at: number;
};

export function* hasCiRerunSteps(
  q: Q,
  itemId: string,
  head: string,
  source: CiRerunSource = "automatic",
  agentTurnVersion?: number,
) {
  const { ciRerun } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(ciRerun)
      .where(
        and(
          eq(ciRerun.itemId, itemId),
          eq(ciRerun.headSha, head),
          eq(ciRerun.source, source),
          ne(ciRerun.runIds, []),
          agentTurnVersion === undefined
            ? undefined
            : eq(ciRerun.agentTurnVersion, agentTurnVersion),
        ),
      ),
  );
  return row !== undefined;
}

export async function hasCiRerun(
  db: Db,
  itemId: string,
  head: string,
  source?: CiRerunSource,
): Promise<boolean> {
  return await db.run((q) => hasCiRerunSteps(q, itemId, head, source));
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
  const { ciRerun } = q.t;
  const claim = and(
    eq(ciRerun.itemId, itemId),
    eq(ciRerun.headSha, head),
    eq(ciRerun.source, source),
    eq(ciRerun.runIds, []),
  );
  if (runIds.length > 0) yield* q.exec(q.orm.update(ciRerun).set({ runIds }).where(claim));
  else yield* q.exec(q.orm.delete(ciRerun).where(claim));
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
  const reruns = rows.map((row): CiRerun => ({
    itemId: row.itemId,
    head: row.headSha,
    source: row.source,
    ...(row.agentTurnVersion !== null ? { agentTurnVersion: row.agentTurnVersion } : {}),
    runIds: row.runIds as number[],
    reason: row.reason,
    at: row.at,
  }));
  return Map.groupBy(reruns, (rerun) => rerun.itemId);
}

export async function listCiReruns(store: Db, itemId: string): Promise<CiRerun[]> {
  return store.run((q) => listCiRerunsSteps(q, itemId));
}
