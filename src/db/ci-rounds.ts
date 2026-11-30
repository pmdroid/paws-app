import { asc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { type Q, type Db } from "./db";
import { jsonValue, parsedJson } from "./json-text";
import type { ciRound as ciRoundTable } from "./schema-pg";

export type CiRoundCheck = {
  /** Non-optional check unfinished when the CI collection window expired. */
  waitingForCiFix?: true;
  name: string;
  state: "passed" | "failed" | "running" | "skipped";
  url: string | null;
  startedAt: string | null;
  completedAt: string | null;
  logTail: string | null;
  logSource: "actions" | "summary" | null;
};

/**
 * One failed CI read of a pull request head: every check on it, and what Paws did next.
 * `agent` sent it back for fix `fix` of `fixLimit`; `asked` asked in Linear because the
 * fixes were spent; `failed` stopped the task.
 */
export type CiRound = {
  itemId: string;
  head: string;
  runId: string | null;
  next: "agent" | "asked" | "failed";
  fix: number | null;
  fixLimit: number;
  checks: CiRoundCheck[];
  recordedAt: number;
};

/** One round per head. A head read again replaces its checks and outcome. */
export function* recordCiRoundSteps(q: Q, round: CiRound) {
  const { ciRound } = q.t;
  yield* q.exec(
    q.orm
      .insert(ciRound)
      .values({
        itemId: round.itemId,
        head: round.head,
        runId: round.runId,
        next: round.next,
        fix: round.fix,
        fixLimit: round.fixLimit,
        checks: jsonValue(q, round.checks),
        recordedAt: round.recordedAt,
      })
      .onConflictDoUpdate({
        target: [ciRound.itemId, ciRound.head],
        set: {
          runId: sql`excluded.run_id`,
          next: sql`excluded.next`,
          fix: sql`excluded.fix`,
          fixLimit: sql`excluded.fix_limit`,
          checks: sql`excluded.checks`,
          recordedAt: sql`excluded.recorded_at`,
        },
      }),
  );
}

export async function recordCiRound(store: Db, round: CiRound): Promise<void> {
  await store.run((q) => recordCiRoundSteps(q, round));
}

function ciRoundOf(q: Q, row: typeof ciRoundTable.$inferSelect): CiRound {
  return {
    itemId: row.itemId,
    head: row.head,
    runId: row.runId,
    next: row.next as CiRound["next"],
    fix: row.fix,
    fixLimit: row.fixLimit,
    checks: parsedJson<CiRoundCheck[]>(q, row.checks),
    recordedAt: row.recordedAt,
  };
}

function orderedCiRounds(q: Q, where: SQL | undefined) {
  const { ciRound } = q.t;
  return q.orm
    .select()
    .from(ciRound)
    .where(where)
    .orderBy(asc(ciRound.recordedAt), ...[asc(ciRound.itemId), asc(ciRound.head)]);
}

/** Oldest first. */
export function* listCiRoundsSteps(q: Q, itemId?: string) {
  const rows = yield* q.all(
    orderedCiRounds(q, itemId === undefined ? undefined : eq(q.t.ciRound.itemId, itemId)),
  );
  return rows.map((row) => ciRoundOf(q, row));
}

export function* listCiRoundsForItemsSteps(q: Q, itemIds: readonly string[]) {
  const found = new Map<string, CiRound[]>();
  if (itemIds.length === 0) return found;
  for (const row of yield* q.all(orderedCiRounds(q, inArray(q.t.ciRound.itemId, [...itemIds]))))
    found.set(row.itemId, [...(found.get(row.itemId) ?? []), ciRoundOf(q, row)]);
  return found;
}

export async function listCiRounds(store: Db, itemId?: string): Promise<CiRound[]> {
  return store.run((q) => listCiRoundsSteps(q, itemId));
}
