import type { FallbackOutcome } from "./schema-pg";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { ulid } from "../core";
import type { Q, Steps } from "./db";
import { newestExecutionSteps } from "./executions";
import { getWorkItemSteps } from "./items";
import { jsonField, jsonFromText } from "./json-text";
import { itemOwnerScopeRowSteps } from "./runner-eligibility";
import { getRunSteps } from "./runs";
import { lastTurnSteps, turnKey, turnRunId } from "./turn-executions";

export type { FallbackOutcome };

export type FallbackHistory = {
  excluded: string[];
  recoveries: number;
  pendingUsage?: string;
  stops?: { where: string; reason: string; category: string | null }[];
};

type Stop = {
  runId: string;
  callId: string;
  policyKey: string;
  outcome: FallbackOutcome;
  runnerId: string;
  excludedKey: string;
  failure?: { where: string; reason: string; category: string | null };
};

/* Invariant: Saved beside the result of the number that failed. `over` once the work it belongs to went on well. */
type SavedStop = Stop & { generation: number; place: string; over?: true };

function* stopsSteps(q: Q, workspaceId: string, itemId: string, runId: string, callId: string) {
  const { execution: e } = q.t;
  return yield* q.all(
    q.orm
      .select({ id: e.id, stop: sql<SavedStop>`${e.result}->'stop'` })
      .from(e)
      .where(
        and(
          ...[eq(e.workspaceId, workspaceId), eq(e.key, turnKey(itemId))],
          eq(jsonField(e.result, "stop", "runId"), runId),
          eq(jsonField(e.result, "stop", "callId"), callId),
          sql`${jsonField(e.result, "stop", "over")} IS NULL`,
        ),
      )
      .orderBy(asc(e.number)),
  );
}

function* runItemSteps(q: Q, runId: string) {
  const itemId = (yield* getRunSteps(q, runId))?.itemId;
  const scope = itemId ? yield* itemOwnerScopeRowSteps(q, itemId) : null;
  if (!itemId || !scope?.workspaceId) return null;
  return { itemId, workspaceId: scope.workspaceId, team: scope.teamId };
}

/* Invariant: A turn that failed keeps the stop itself. A failure before any command was sent gets its own number, which
 * ended at once and which the next turn names as the one before it.
 */
export function* recordFallbackAttemptSteps(
  q: Q,
  { now, turn, ...input }: Stop & { now: number; turn?: string },
): Steps<boolean> {
  const { execution: e, runnerCommand, runnerCommandAccount, runnerWork } = q.t;
  const owner = yield* runItemSteps(q, input.runId);
  if (!owner) return false;
  const { itemId, workspaceId, team } = owner;
  yield* getWorkItemSteps(q, itemId, true);
  const work = yield* q.one(
    q.orm
      .select({ generation: runnerWork.generation })
      .from(runnerWork)
      .where(and(eq(runnerWork.runId, input.runId), eq(runnerWork.runnerId, input.runnerId))),
  );
  const generation = work?.generation ?? 0;
  const account = yield* q.one(
    q.orm
      .select({ accountId: runnerCommandAccount.accountId })
      .from(runnerCommand)
      .innerJoin(runnerCommandAccount, eq(runnerCommandAccount.commandId, runnerCommand.id))
      .where(
        and(
          eq(runnerCommand.runId, input.runId),
          eq(runnerCommand.runnerId, input.runnerId),
          eq(runnerCommand.generation, generation),
          inArray(runnerCommand.kind, ["run", "review"]),
        ),
      )
      .orderBy(desc(runnerCommand.ordinal))
      .limit(1),
  );
  const stops = yield* stopsSteps(q, workspaceId, itemId, input.runId, input.callId);
  if (
    stops.some(
      ({ stop }) =>
        stop.runnerId === input.runnerId &&
        stop.generation === generation &&
        stop.excludedKey === input.excludedKey &&
        stop.outcome === input.outcome,
    )
  )
    return false;
  const stop: SavedStop = { ...input, generation, place: account?.accountId ?? input.runnerId };
  const saved = jsonFromText(JSON.stringify({ stop }));
  if (turn) {
    const kept = yield* q.all(
      q.orm
        .update(e)
        .set({ result: sql`COALESCE(${e.result}, '{}'::jsonb) || ${saved}` })
        .where(and(eq(e.id, turn), eq(e.key, turnKey(itemId))))
        .returning({ id: e.id }),
    );
    if (kept.length) return true;
  }
  const last = yield* newestExecutionSteps(q, workspaceId, turnKey(itemId));
  const { runId, runnerId } = input;
  const before = yield* lastTurnSteps(q, workspaceId, itemId);
  const ofRun = before && turnRunId(before) === runId;
  yield* q.exec(
    q.orm.insert(e).values({
      ...{ id: ulid(now), workspaceId, team, kind: "runner", key: turnKey(itemId) },
      number: (last?.number ?? 0) + 1,
      input: {
        ...{ runId, runnerId },
        ...(ofRun ? { after: { execution: before.id, reason: before.reason } } : {}),
      },
      ...{ changes: false, limitMs: 1, state: "failed", result: saved },
      reason: input.failure?.reason ?? input.outcome,
      ...{ createdAt: now, endedAt: now },
    }),
  );
  return true;
}

export function* fallbackHistorySteps(
  q: Q,
  runId: string,
  callId: string,
  policyKey: string,
): Steps<FallbackHistory> {
  const owner = yield* runItemSteps(q, runId);
  const rows = owner
    ? (yield* stopsSteps(q, owner.workspaceId, owner.itemId, runId, callId)).map(({ stop }) => stop)
    : [];
  const excluded: string[] = [];
  for (const row of rows)
    if (row.policyKey === policyKey && row.excludedKey && !excluded.includes(row.excludedKey))
      excluded.push(row.excludedKey);
  const last = rows.at(-1);
  return {
    excluded,
    ...(last?.outcome === "usage_limit" ? { pendingUsage: last.place } : {}),
    ...(rows.length
      ? {
          stops: rows.map((row) => ({
            where: row.failure?.where ?? row.runnerId,
            reason: row.failure?.reason ?? row.outcome,
            category: row.failure?.category ?? null,
          })),
        }
      : {}),
    recoveries: rows.filter(
      (row, index) =>
        row.outcome !== "usage_limit" ||
        (index + 1 < rows.length && rows[index + 1]!.place !== row.place),
    ).length,
  };
}

export function* closeFallbackAttemptsSteps(q: Q, runId: string, callId: string): Steps<void> {
  const { execution: e } = q.t;
  const owner = yield* runItemSteps(q, runId);
  if (!owner) return;
  const rows = yield* stopsSteps(q, owner.workspaceId, owner.itemId, runId, callId);
  if (!rows.length) return;
  yield* q.exec(
    q.orm
      .update(e)
      .set({ result: sql`jsonb_set(${e.result}, '{stop,over}', 'true')` })
      .where(
        inArray(
          e.id,
          rows.map(({ id }) => id),
        ),
      ),
  );
}
