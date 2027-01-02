import { createHash } from "node:crypto";
import { and, desc, eq, gt, gte, ilike, inArray, notInArray, or, sql, type SQL } from "drizzle-orm";
import { JOB_KIND, type RestartReason } from "../core";
import { type Db, type Q, type Steps } from "./db";
import { fixRecordSteps, type FixRound } from "./fix-records";
import { haltSteps } from "./halt";
import { spendSplitGrantedSteps } from "./link-asks";
import { applyWorkItemEventSteps, saveCheckpointSteps, type WorkItemRecord } from "./items";
import { emitJobReady, reenqueueJobSteps } from "./jobs";
import { mergeCallInFlightSteps } from "./delivery-executions";
import { markRunSteps } from "./runs";

export type RestartHandoff = {
  reason: RestartReason;
  body: string;
  mark?: string;
  now: number;
  jobKey?: string;
  limit?: number;
  fixRound?: boolean;
  freshRun?: boolean;
  fix?: FixRound;
  unfinishedCloseout?: string;
  carried?: Record<string, unknown>;
  keepFixRounds?: boolean;
  sameTry?: boolean;
};

export async function restart(
  store: Db,
  item: WorkItemRecord,
  handoff: RestartHandoff,
): Promise<number | null> {
  const result = await store.transaction((q) => restartSteps(q, item, handoff));
  if (result?.armed) emitJobReady(store);
  return result?.id ?? null;
}

export function* restartSteps(
  q: Q,
  item: WorkItemRecord,
  handoff: RestartHandoff,
): Steps<{ id: number; armed: boolean } | null> {
  const { workItem, restartHold } = q.t;
  if (yield* mergeCallInFlightSteps(q, item.id)) return null;
  if (!(yield* haltSteps(q, item, handoff.now))) return null;
  if (item.currentRunId) yield* markRunSteps(q, item.currentRunId, "ended", handoff.now);
  if (item.state === "failed")
    yield* q.exec(
      q.orm
        .update(workItem)
        .set({ cancelRequested: 0, recoveryAttempts: 0 })
        .where(eq(workItem.id, item.id)),
    );
  const record = {
    kind: "restart" as const,
    reason: handoff.reason,
    payloadDigest: handoff.mark ?? createHash("sha256").update(handoff.body).digest("hex"),
    now: handoff.now,
  };
  const queued = yield* applyWorkItemEventSteps(q, item.id, "restart", record);
  yield* q.exec(q.orm.delete(restartHold).where(eq(restartHold.itemId, item.id)));
  if (item.checkpoint) {
    const { bypassRequest: _answered, ...checkpoint } = item.checkpoint;
    yield* saveCheckpointSteps(q, item.id, { ...checkpoint, phase: "running" });
  }
  const fixReason = handoff.fix?.reason ?? (handoff.reason === "answer" ? null : handoff.reason);
  if (fixReason !== null && !handoff.carried)
    yield* fixRecordSteps(q, item, {
      reason: fixReason,
      triggers: handoff.fix?.triggers ?? {},
      headBefore: handoff.fix?.headBefore ?? item.checkpoint?.wipCommit ?? item.acceptedHead,
      now: handoff.now,
    });
  const jobKey = handoff.jobKey ?? `restart:${item.id}:${queued.version}`;
  const after = yield* latestHumanTurnSteps(q, item.id);
  const payload = {
    itemId: item.id,
    runId: item.currentRunId,
    handoff: handoff.body,
    reason: handoff.reason,
    ...(handoff.limit !== undefined ? { limit: handoff.limit } : {}),
    ...(handoff.fixRound ? { fixRound: true } : {}),
    ...(handoff.freshRun ? { freshRun: true } : {}),
    ...(handoff.unfinishedCloseout ? { unfinishedCloseout: handoff.unfinishedCloseout } : {}),
    ...(handoff.carried
      ? { ...handoff.carried, ...(handoff.keepFixRounds ? {} : { fixRounds: 0 }) }
      : {}),
    ...(handoff.sameTry ? yield* replacedVmSteps(q, item.id) : {}),
  };
  const job = yield* reenqueueJobSteps(
    q,
    {
      queue: JOB_KIND.resume,
      jobKey,
      payload,
      now: handoff.now,
    },
    (previous) => {
      if (handoff.carried || (!FIX_REASONS.includes(handoff.reason) && !handoff.fixRound))
        return payload;
      const old = previous?.payload as { fixRoundsAfter?: number; fixRounds?: number } | undefined;
      const inWindow =
        old?.fixRoundsAfter === after ||
        (old?.fixRoundsAfter === undefined && previous !== null && previous.activationId > after);
      return {
        ...payload,
        fixRounds: (inWindow ? (old?.fixRounds ?? 1) : 0) + 1,
        fixRoundsAfter: after,
      };
    },
  );
  if (!job.pending) throw new Error("restart requires a pending resume job");
  return { id: job.id, armed: job.armed };
}

const FIX_REASONS: readonly string[] = ["findings", "ci", "review"];

type Payload =
  | "itemId"
  | "reason"
  | "handoff"
  | "fixRound"
  | "fixRounds"
  | "fixRoundsAfter"
  | "limit"
  | "recoveryAgent"
  | "replacedVm"
  | "spendSplit";

function text(q: Q, key: Payload): SQL {
  const { payload } = q.t.job;
  return sql`(${payload}->>${sql.raw(`'${key}'`)})`;
}

function number(q: Q, key: Payload): SQL {
  const { payload } = q.t.job;
  const field = sql.raw(`'${key}'`);
  return sql`(CASE WHEN jsonb_typeof(${payload}->${field}) = 'number'
        THEN (${payload}->>${field})::float8 END)`;
}

function one(q: Q, key: Payload): SQL {
  const { payload } = q.t.job;
  return sql`COALESCE((${payload}->${sql.raw(`'${key}'`)}) IN ('true'::jsonb, '1'::jsonb), false)`;
}

const humanTurn = (q: Q) =>
  or(ilike(q.t.job.jobKey, "linear-turn:%"), sql`${text(q, "reason")} = 'answer'`);

export function* latestHumanTurnSteps(q: Q, itemId: string): Steps<number> {
  const { job } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: sql<number>`COALESCE(MAX(${job.activationId}), 0)`.mapWith(Number) })
      .from(job)
      .where(
        and(eq(job.queue, JOB_KIND.resume), sql`${text(q, "itemId")} = ${itemId}`, humanTurn(q)),
      ),
  );
  return row!.id;
}

export function* restartsSinceHumanTurnSteps(q: Q, itemId: string, prefix: string): Steps<number> {
  const { job } = q.t;
  const after = yield* latestHumanTurnSteps(q, itemId);
  const row = yield* q.one(
    q.orm
      .select({ count: sql<number>`COUNT(*)`.mapWith(Number) })
      .from(job)
      .where(
        and(
          eq(job.queue, JOB_KIND.resume),
          sql`${text(q, "itemId")} = ${itemId}`,
          sql`substr(${job.jobKey}, 1, ${prefix.length}) = ${prefix}`,
          gt(job.activationId, after),
        ),
      ),
  );
  return row!.count;
}

/* Why: Each retry gets a new run, and finished jobs are pruned. So every job that goes on with the same try
 * takes the mark from the one before it, and a restart for something new starts without it. */
export function* replacedVmSteps(q: Q, itemId: string): Steps<{ replacedVm?: string }> {
  const { job } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ replacedVm: sql<string | null>`${text(q, "replacedVm")}` })
      .from(job)
      .where(
        and(
          inArray(job.queue, [JOB_KIND.start, JOB_KIND.resume]),
          sql`${text(q, "itemId")} = ${itemId}`,
        ),
      )
      .orderBy(desc(job.activationId))
      .limit(1),
  );
  return row?.replacedVm ? { replacedVm: row.replacedVm } : {};
}

// Why: Latest human retry window, ordered by activation rather than reusable row id.
export async function latestHumanTurn(store: Db, itemId: string): Promise<number> {
  return store.run((q) => latestHumanTurnSteps(q, itemId));
}

export function* fixRoundsSteps(q: Q, itemId: string): Steps<number> {
  const { job } = q.t;
  const after = yield* latestHumanTurnSteps(q, itemId);
  const row = yield* q.one(
    q.orm
      .select({
        count: sql<number>`COALESCE(SUM(COALESCE(${number(q, "fixRounds")}, 1)), 0)`.mapWith(
          Number,
        ),
      })
      .from(job)
      .where(
        and(
          eq(job.queue, JOB_KIND.resume),
          sql`${text(q, "itemId")} = ${itemId}`,
          or(sql`${text(q, "reason")} IN ('findings', 'ci', 'review')`, one(q, "fixRound")),
          or(
            sql`${number(q, "fixRoundsAfter")} = ${after}`,
            and(sql`${text(q, "fixRoundsAfter")} IS NULL`, gt(job.activationId, after)),
          ),
        ),
      ),
  );
  return row!.count;
}

export async function fixRounds(store: Db, itemId: string): Promise<number> {
  return store.run((q) => fixRoundsSteps(q, itemId));
}

/* Invariant: How often a fix was tried since a person last said something, and after how many Paws stops. */
export type FixTries = Readonly<{ round: number; most: number | null }>;

/* Invariant: The count of `fixRoundsSteps` with the limit of the newest restart, for many items in one query. */
export function* fixTriesSteps(q: Q, itemIds: readonly string[]): Steps<Map<string, FixTries>> {
  const { job } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        itemId: sql<string>`${text(q, "itemId")}`,
        id: job.activationId,
        human: sql<boolean>`coalesce(${humanTurn(q)}, false)`,
        reason: sql<string | null>`${text(q, "reason")}`,
        fix: one(q, "fixRound") as SQL<boolean>,
        rounds: number(q, "fixRounds") as SQL<number | null>,
        after: number(q, "fixRoundsAfter") as SQL<number | null>,
        limit: number(q, "limit") as SQL<number | null>,
      })
      .from(job)
      .where(and(eq(job.queue, JOB_KIND.resume), inArray(text(q, "itemId"), [...itemIds])))
      .orderBy(desc(job.activationId)),
  );
  const tries = [...Map.groupBy(rows, (row) => row.itemId)].map(([itemId, jobs]) => {
    const since = jobs.find(({ human }) => human)?.id ?? 0;
    const counted = jobs.filter(
      ({ id, reason, fix, after }) =>
        (fix || FIX_REASONS.includes(reason ?? "")) &&
        (after === null ? id > since : after === since),
    );
    return [
      itemId,
      {
        round: counted.reduce((sum, { rounds }) => sum + (rounds ?? 1), 0),
        most: jobs.find(({ reason }) => reason !== null)?.limit ?? null,
      },
    ] as const;
  });
  return new Map(tries);
}

export function* restartLimitSteps(q: Q, itemId: string): Steps<number | null> {
  const { job } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ limit: sql<unknown>`${number(q, "limit")}` })
      .from(job)
      .where(
        and(
          eq(job.queue, JOB_KIND.resume),
          sql`${text(q, "itemId")} = ${itemId}`,
          sql`${text(q, "reason")} IS NOT NULL`,
        ),
      )
      .orderBy(desc(job.activationId))
      .limit(1),
  );
  return typeof row?.limit === "number" ? row.limit : null;
}

export function* pendingRestartHandoffSteps(
  q: Q,
  itemId: string,
): Steps<{ handoff?: string; limit?: number; recoveryAgent?: string; spendSplit?: string }> {
  const { job } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        status: job.status,
        handoff: sql<string | null>`${text(q, "handoff")}`,
        recoveryAgent: sql<string | null>`${text(q, "recoveryAgent")}`,
        spendSplit: sql<string | null>`${text(q, "spendSplit")}`,
        limit: sql<unknown>`${number(q, "limit")}`,
        runAt: job.runAt,
      })
      .from(job)
      .where(
        and(
          inArray(job.queue, [JOB_KIND.start, JOB_KIND.resume]),
          sql`${text(q, "itemId")} = ${itemId}`,
        ),
      )
      .orderBy(desc(job.activationId))
      .limit(1),
  );
  if (!row || !row.handoff?.trim()) return {};
  const split = row.spendSplit && (yield* spendSplitGrantedSteps(q, row.spendSplit));
  if (row.status === "done" && !split && !(yield* turnInterruptedSinceSteps(q, itemId, row.runAt)))
    return {};
  return {
    handoff: row.handoff,
    ...(typeof row.limit === "number" ? { limit: row.limit } : {}),
    ...(row.recoveryAgent ? { recoveryAgent: row.recoveryAgent } : {}),
    ...(row.spendSplit ? { spendSplit: row.spendSplit } : {}),
  };
}

/* Why: Recover the latest unfinished agent input. Inspect the latest activation before its
 * handoff so an older cancelled job cannot resurrect input after a newer turn completed.
 */
export async function pendingRestartHandoff(
  store: Db,
  itemId: string,
): Promise<{ handoff?: string; limit?: number; recoveryAgent?: string; spendSplit?: string }> {
  return store.run((q) => pendingRestartHandoffSteps(q, itemId));
}

const UNSETTLED_EXITS = ["lease_expired", "deferred"];

function* turnInterruptedSinceSteps(q: Q, itemId: string, since: number): Steps<boolean> {
  const { workItemEvent } = q.t;
  const started = (yield* q.one(
    q.orm
      .select({ id: sql<number | null>`max(${workItemEvent.id})`.mapWith(Number) })
      .from(workItemEvent)
      .where(
        and(
          eq(workItemEvent.itemId, itemId),
          eq(workItemEvent.toState, "running"),
          gte(workItemEvent.at, since),
        ),
      ),
  ))?.id;
  if (started == null) return false;
  const settledExit = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(workItemEvent)
      .where(
        and(
          eq(workItemEvent.itemId, itemId),
          eq(workItemEvent.fromState, "running"),
          gt(workItemEvent.id, started),
          notInArray(workItemEvent.event, UNSETTLED_EXITS),
        ),
      )
      .limit(1),
  );
  return settledExit === undefined;
}
