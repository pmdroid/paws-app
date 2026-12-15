import type { RunnerCapacityWaitState } from "./items";
import { RUNNER_LIVE_GRACE_MS, runnerHelperLifetime } from "../runner-protocol";
import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Q, Steps, Db } from "./db";
import { JOB_KIND } from "../core";
import { runnerCapacityWait } from "./items";
import { emitJobReady } from "./jobs";
import { jsonField, jsonText } from "./json-text";
import { schedulerRunnerSlotsSteps } from "./scheduling";
import { runnerLeaseCutoff } from "./runner-lease";
import { runnerSlotCapacitySql } from "./runner-slot-capacity";
import { runnerUpgradingToSteps } from "./runners";
import { auditWorkspaceAccessSteps } from "./workspace";

export const ciWaitingSql = (q: Q, run: string): SQL =>
  sql.raw(
    `EXISTS(SELECT 1 FROM job ci WHERE ci.status='running' AND (ci.payload->>'itemId')=${run}.item_id
    AND (ci.payload->'awakeWait'->>'kind')='ci')`,
  );

const workPurposeSql = (helper: string) =>
  `(${helper}.purpose IS NULL OR ${helper}.purpose NOT IN ('conversation','slack_reply'))`;

export const workHelperSql = (q: Q, helper: string): SQL => sql.raw(workPurposeSql(helper));

const helperIssuedSql = (helper: string) =>
  `${helper}.expires_at - CASE WHEN ${helper}.purpose='finding_groups' THEN ${runnerHelperLifetime("finding_groups")} WHEN ${helper}.purpose='repository_summary' THEN ${runnerHelperLifetime("repository_summary")} WHEN ${helper}.purpose IN ('probe_distill','probe_write') THEN ${runnerHelperLifetime("probe_distill")} ELSE ${runnerHelperLifetime("classify")} END`;

/** Work helpers in the lane: acknowledged, or issued within the runner acknowledgement window. */
export const laneHelperSql = (q: Q, helper: string, now: number): SQL =>
  sql.raw(
    `(${workPurposeSql(helper)} AND (${helper}.acknowledged_at IS NOT NULL
      OR ${helperIssuedSql(helper)}>${Math.trunc(now) - RUNNER_LIVE_GRACE_MS}))`,
  );

/** Whether the runner's latest `length` settled work helpers all went unacknowledged. */
export function* undeliveredHelperStreakSteps(
  q: Q,
  runnerId: string,
  now: number,
  length: number,
): Steps<boolean> {
  const { runnerHelper } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ acknowledgedAt: runnerHelper.acknowledgedAt })
      .from(runnerHelper)
      .where(
        and(
          eq(runnerHelper.runnerId, runnerId),
          workHelperSql(q, "runner_helper"),
          or(
            isNotNull(runnerHelper.acknowledgedAt),
            sql.raw(
              `${helperIssuedSql("runner_helper")}<=${Math.trunc(now) - RUNNER_LIVE_GRACE_MS}
              AND COALESCE(runner_helper.ended_at-(${helperIssuedSql("runner_helper")}),${RUNNER_LIVE_GRACE_MS})>=${RUNNER_LIVE_GRACE_MS}`,
            ),
          ),
        ),
      )
      .orderBy(desc(runnerHelper.id))
      .limit(length),
  );
  return rows.length === length && rows.every((row) => row.acknowledgedAt === null);
}

export const TEARDOWN_UNRESOLVED = `(w.ended_at IS NOT NULL AND w.teardown_confirmed_at IS NULL
  AND NOT EXISTS(SELECT 1 FROM runner_result exited WHERE exited.run_id=w.run_id
    AND exited.generation=w.generation AND exited.command_id=w.command_id)
  AND NOT EXISTS(SELECT 1 FROM runner owner WHERE owner.id=w.runner_id AND (
    owner.revoked_at IS NOT NULL
    OR (w.confirmed_at IS NULL AND owner.terminations_since IS NOT NULL
      AND owner.live_reported_at>=owner.terminations_since AND EXISTS(
        SELECT 1 FROM runner_command undelivered WHERE undelivered.id=w.command_id
        AND undelivered.acknowledged_at IS NULL AND owner.live_reported_at>undelivered.expires_at))
    OR (w.lost_at IS NOT NULL AND w.lost_at<COALESCE(owner.terminations_since,w.lost_at+1))
    OR EXISTS(SELECT 1 FROM runner_command stopped WHERE stopped.runner_id=w.runner_id
      AND stopped.run_id=w.run_id AND stopped.generation=w.generation AND stopped.kind='cancel'
      AND stopped.acknowledged_at<COALESCE(owner.terminations_since,stopped.acknowledged_at+1)))))`;
const num = (fragment: SQL) => sql<number>`${fragment}`.mapWith(Number);

const teardownUnresolved = sql.raw(TEARDOWN_UNRESOLVED);

/**
 * Slots Paws may fill on a runner. A lowered desired value applies at once; a raised one waits
 * until the runner reports it applied the value.
 */
export function* runnerHasCapacitySteps(
  q: Q,
  runnerId: string,
  now: number,
  excludeRunId = "",
  additionalReservations = 0,
) {
  const row = yield* runnerOccupancySteps(q, runnerId, now, excludeRunId);
  return row.occupied + additionalReservations < row.capacity;
}

export async function runnerHasCapacity(
  store: Db,
  runnerId: string,
  now: number,
  excludeRunId = "",
  additionalReservations = 0,
): Promise<boolean> {
  return store.run((q) =>
    runnerHasCapacitySteps(q, runnerId, now, excludeRunId, additionalReservations),
  );
}

const SLOT_WORK_KINDS = ["run", "review", "task", "check"];

export const planningRunSql = (runId: SQL) =>
  sql`EXISTS(SELECT 1 FROM run pr JOIN work_item_task pt ON pt.item_id=pr.item_id
    WHERE pr.id=${runId} AND pt.plan_scope='project')`;

const occupiedWorkSql = (now: number, excludeRunId = "") =>
  sql`NOT EXISTS(SELECT 1 FROM runner_command command WHERE command.id=w.command_id
    AND command.kind NOT IN ${SLOT_WORK_KINDS})
  AND NOT ${planningRunSql(sql`w.run_id`)}
  AND ((w.ended_at IS NULL AND w.lease_until>${runnerLeaseCutoff(now)} AND w.run_id<>${excludeRunId})
    OR ${teardownUnresolved})`;

const unreleasedRetro = sql`released_at IS NULL`;

export const runnerSlotOccupancySql = (runnerId: string | SQL, now: number, excludeRunId = "") =>
  num(sql`(SELECT count(*) FROM runner_work w WHERE w.runner_id=${runnerId}
    AND ${occupiedWorkSql(now, excludeRunId)}) +
  (SELECT count(*) FROM retro_dispatch WHERE runner_id=${runnerId} AND ${unreleasedRetro})`);

export function* runnerOccupancySteps(q: Q, runnerId: string, now: number, excludeRunId = "") {
  const { runner, runnerCapacity: c } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        capacity: runnerSlotCapacitySql(runner.isolation, c.capacity, c.desired),
        occupied: runnerSlotOccupancySql(runnerId, now, excludeRunId),
      })
      .from(sql`(SELECT 1) AS occupancy`)
      .leftJoin(runner, eq(runner.id, runnerId))
      .leftJoin(c, eq(c.runnerId, runnerId)),
  );
  return row!;
}

export function* runnerSlotMetricsSteps(q: Q, now: number) {
  const { runner, runnerCapacity: c } = q.t;
  // One series per name: revoked rows stop exporting, and if two live rows ever share a
  // name, the most recently seen one wins.
  return yield* q.all(
    q.orm
      .selectDistinctOn([runner.name], {
        name: runner.name,
        lastSeenAt: runner.lastSeenAt,
        capacity: sql<number | null>`case when ${c.capacity} is not null
          then ${runnerSlotCapacitySql(runner.isolation, c.capacity, c.desired)} end`.mapWith(
          Number,
        ),
        occupied: runnerSlotOccupancySql(sql`${runner.id}`, now),
      })
      .from(runner)
      .leftJoin(c, eq(c.runnerId, runner.id))
      .where(and(isNull(runner.revokedAt), ne(runner.status, "revoked")))
      .orderBy(
        runner.name,
        sql`${runner.lastSeenAt} desc nulls last`,
        desc(runner.createdAt),
        desc(runner.id),
      ),
  );
}

export function* runnerFixSlotsSteps(q: Q, runnerId: string) {
  const { runner: r, runnerCapacity: c } = q.t;
  return yield* q.one(
    q.orm
      .select({
        fixSlots: r.fixSlots,
        capacity: runnerSlotCapacitySql(r.isolation, c.capacity, c.desired),
      })
      .from(r)
      .leftJoin(c, eq(c.runnerId, r.id))
      .where(eq(r.id, runnerId)),
  );
}

export function* setRunnerFixSlotsSteps(q: Q, runnerId: string, fixSlots: number) {
  const { runner: r } = q.t;
  yield* q.exec(q.orm.update(r).set({ fixSlots }).where(eq(r.id, runnerId)));
}

export function* setRunnerPrioritySteps(q: Q, runnerId: string, priority: number) {
  const { runner: r } = q.t;
  yield* q.exec(q.orm.update(r).set({ priority }).where(eq(r.id, runnerId)));
}

export async function runnerOccupancy(
  store: Db,
  runnerId: string,
  now: number,
  excludeRunId = "",
): Promise<{ capacity: number; occupied: number }> {
  return store.run((q) => runnerOccupancySteps(q, runnerId, now, excludeRunId));
}

export function* runnerSlotsHeldBetweenCommandsSteps(
  q: Q,
  runnerId: string,
  now: number,
  excludeRunId = "",
) {
  const holders = (yield* betweenCommandHoldersSteps(q, [runnerId], now)).map((row) => row.runId);
  return holders.includes(excludeRunId) ? 0 : holders.length;
}

function* betweenCommandHoldersSteps(q: Q, runnerIds: string[], now: number) {
  const w = alias(q.t.runnerWork, "w");
  const r = alias(q.t.run, "r");
  const { runnerResult: result } = q.t;
  return yield* q.all(
    q.orm
      .select({ runnerId: w.runnerId, runId: w.runId })
      .from(w)
      .innerJoin(r, eq(r.id, w.runId))
      .where(
        and(
          inArray(w.runnerId, runnerIds),
          or(
            isNotNull(w.endedAt),
            and(
              lte(w.leaseUntil, runnerLeaseCutoff(now)),
              exists(
                q.orm
                  .select({ one: sql`1` })
                  .from(result)
                  .where(
                    and(
                      eq(result.runId, w.runId),
                      eq(result.generation, w.generation),
                      eq(result.commandId, w.commandId),
                    ),
                  ),
              ),
            ),
          ),
          inArray(r.status, ["active", "provisioning"]),
          sql`NOT ${teardownUnresolved}`,
          sql`NOT ${planningRunSql(sql`w.run_id`)}`,
          sql`NOT ${ciWaitingSql(q, "r")}`,
          sql`NOT EXISTS(SELECT 1 FROM runner_execution_usage u WHERE u.run_id=w.run_id
            AND u.runner_id<>w.runner_id AND u.ended_at IS NOT NULL AND NOT EXISTS(
              SELECT 1 FROM runner_execution_usage mine WHERE mine.run_id=u.run_id
              AND mine.runner_id=w.runner_id AND mine.started_at>=u.started_at))`,
        ),
      ),
  );
}

export type RunnerFleetOccupancy = {
  capacity: number;
  occupied: number;
  leasedRunIds: string[];
  holderRunIds: string[];
};

/** Occupancy of every listed runner, read in one pass with each run's share kept apart. */
export function* runnerFleetOccupancySteps(q: Q, runnerIds: string[], now: number) {
  const fleet = new Map<string, RunnerFleetOccupancy>(
    runnerIds.map((id) => [id, { capacity: 1, occupied: 0, leasedRunIds: [], holderRunIds: [] }]),
  );
  if (!runnerIds.length) return fleet;
  const { runner: r, runnerCapacity: c, retroDispatch: retro } = q.t;
  const w = alias(q.t.runnerWork, "w");
  for (const row of yield* q.all(
    q.orm
      .select({
        runnerId: c.runnerId,
        capacity: runnerSlotCapacitySql(r.isolation, c.capacity, c.desired),
      })
      .from(c)
      .leftJoin(r, eq(r.id, c.runnerId))
      .where(inArray(c.runnerId, runnerIds)),
  ))
    fleet.get(row.runnerId)!.capacity = row.capacity;
  for (const row of yield* q.all(
    q.orm
      .select({ runnerId: w.runnerId, runId: w.runId, endedAt: w.endedAt })
      .from(w)
      .where(and(inArray(w.runnerId, runnerIds), occupiedWorkSql(now))),
  )) {
    const runner = fleet.get(row.runnerId)!;
    runner.occupied += 1;
    if (row.endedAt === null) runner.leasedRunIds.push(row.runId);
  }
  for (const row of yield* q.all(
    q.orm
      .select({ runnerId: retro.runnerId, count: num(sql`count(*)`) })
      .from(retro)
      .where(and(inArray(retro.runnerId, runnerIds), unreleasedRetro))
      .groupBy(retro.runnerId),
  ))
    if (row.runnerId) fleet.get(row.runnerId)!.occupied += row.count;
  for (const row of yield* betweenCommandHoldersSteps(q, runnerIds, now))
    fleet.get(row.runnerId)!.holderRunIds.push(row.runId);
  return fleet;
}

/** Planning sessions per runner: leased work and reservations not yet assigned there. */
export function* runnerPlanningSessionsSteps(q: Q, now: number, excludeRunId = "") {
  const { runnerWork: w, runnerReservation: v } = q.t;
  const rows = yield* q.all(
    q.orm
      .selectDistinct({ runnerId: w.runnerId, runId: w.runId })
      .from(w)
      .where(
        and(
          isNull(w.endedAt),
          gt(w.leaseUntil, runnerLeaseCutoff(now)),
          ne(w.runId, excludeRunId),
          planningRunSql(sql`${w.runId}`),
        ),
      )
      .union(
        q.orm
          .select({ runnerId: v.runnerId, runId: v.runId })
          .from(v)
          .where(
            and(gt(v.expiresAt, now), ne(v.runId, excludeRunId), planningRunSql(sql`${v.runId}`)),
          ),
      ),
  );
  const sessions = new Map<string, number>();
  for (const row of rows) sessions.set(row.runnerId, (sessions.get(row.runnerId) ?? 0) + 1);
  return sessions;
}

function* runnerOccupancyCapacitySteps(q: Q, runnerId: string) {
  const { runner, runnerCapacity: c } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ capacity: runnerSlotCapacitySql(runner.isolation, c.capacity, c.desired, 0) })
      .from(sql`(SELECT 1) AS occupancy`)
      .leftJoin(runner, eq(runner.id, runnerId))
      .leftJoin(c, eq(c.runnerId, runnerId)),
  );
  return row!.capacity;
}

export async function runnerSlotsHeldBetweenCommands(
  store: Db,
  runnerId: string,
  now: number,
  excludeRunId = "",
): Promise<number> {
  return store.run((q) => runnerSlotsHeldBetweenCommandsSteps(q, runnerId, now, excludeRunId));
}

export function* activeRunnerIdsSteps(q: Q, now: number) {
  const { runner } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: runner.id })
      .from(runner)
      .where(
        and(
          eq(runner.status, "active"),
          isNull(runner.revokedAt),
          gt(runner.lastSeenAt, now - 60_000),
        ),
      ),
  );
  return rows.map((row) => row.id);
}

export function* slotWaitRunnersSteps(
  q: Q,
  runId: string,
  wait: RunnerCapacityWaitState,
  now: number,
): Steps<readonly string[]> {
  if (wait.runnerIds.length === 0) return wait.runnerIds;
  const { runnerWork } = q.t;
  const placed = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(runnerWork)
      .where(eq(runnerWork.runId, runId))
      .limit(1),
  );
  if (placed) return wait.runnerIds;
  const known = new Set([...wait.runnerIds, ...(wait.online ?? [])]);
  const active = yield* activeRunnerIdsSteps(q, now);
  return [...wait.runnerIds, ...active.filter((id) => !known.has(id))];
}

export async function slotWaitRunners(
  store: Db,
  runId: string,
  wait: RunnerCapacityWaitState,
  now: number,
): Promise<readonly string[]> {
  return store.run((q) => slotWaitRunnersSteps(q, runId, wait, now));
}

export function* runnerSlotFreeSteps(q: Q, runnerIds: readonly string[], now: number, runId = "") {
  const ids = runnerIds.length ? runnerIds : yield* activeRunnerIdsSteps(q, now);
  for (const id of ids) {
    if ((yield* runnerUpgradingToSteps(q, id)) !== null) continue;
    const held = yield* runnerSlotsHeldBetweenCommandsSteps(q, id, now, runId);
    if (yield* runnerHasCapacitySteps(q, id, now, runId, held)) return true;
  }
  return false;
}

export function* wakeRunnerSlotWaitsSteps(q: Q, runnerId: string, now: number): Steps<boolean> {
  const { job } = q.t;
  const parked = yield* q.all(
    q.orm
      .select({ id: job.id, payload: jsonText(job.payload) })
      .from(job)
      .where(
        and(
          eq(job.status, "pending"),
          inArray(job.queue, [JOB_KIND.start, JOB_KIND.resume, JOB_KIND.reverify]),
          isNotNull(jsonField(job.payload, "capacityWait")),
        ),
      ),
  );
  let woke = yield* wakeReviewerWaitsSteps(q, now);
  for (const row of parked) {
    const payload = JSON.parse(row.payload) as Record<string, unknown>;
    const wait = runnerCapacityWait(payload);
    if (!wait) continue;
    woke = true;
    const online = wait.online?.filter((id) => id !== runnerId);
    yield* q.exec(
      q.orm
        .update(job)
        .set({
          runAt: now,
          payload: {
            ...payload,
            capacityWait: {
              ...wait,
              // Placed runs keep a bounded retry list too. Recheck the runner whose
              // eligibility changed; placement still enforces scope and online pins.
              runnerIds: wait.runnerIds.length ? [...new Set([...wait.runnerIds, runnerId])] : [],
              ...(online ? { online } : {}),
            },
          },
        })
        .where(and(eq(job.id, row.id), eq(job.status, "pending"))),
    );
  }
  const tickIsLater = and(
    eq(job.queue, JOB_KIND.schedulerTick),
    eq(job.status, "pending"),
    gt(job.runAt, now),
  );
  const tick = yield* q.one(q.orm.select({ id: job.id }).from(job).where(tickIsLater).limit(1));
  if (!tick) return woke;
  yield* q.exec(q.orm.update(job).set({ runAt: now }).where(tickIsLater));
  return true;
}

export function* wakeReviewerWaitsSteps(q: Q, now: number): Steps<boolean> {
  const { job } = q.t;
  const woke = yield* q.all(
    q.orm
      .update(job)
      .set({ runAt: now })
      .where(
        and(
          eq(job.status, "pending"),
          eq(job.queue, JOB_KIND.reverify),
          isNotNull(jsonField(job.payload, "verificationWaitReason")),
        ),
      )
      .returning({ id: job.id }),
  );
  return woke.length > 0;
}

export async function wakeRunnerSlotWaits(store: Db, runnerId: string, now: number): Promise<void> {
  if (await store.run((q) => wakeRunnerSlotWaitsSteps(q, runnerId, now))) emitJobReady(store);
}

export async function runnerSlotFree(
  store: Db,
  runnerIds: readonly string[],
  now: number,
  runId = "",
): Promise<boolean> {
  return store.run((q) => runnerSlotFreeSteps(q, runnerIds, now, runId));
}

/**
 * Records the capacity a runner applied and, from runners that report it, the host ceiling.
 * Returns the concurrency the runner should apply. Regular runners without a ceiling keep
 * their own concurrency.
 */
export function* recordRunnerCapacitySteps(
  q: Q,
  runnerId: string,
  capacity: number,
  ceiling?: number,
  conversations?: number,
): Steps<number | undefined> {
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 16)
    throw new Error("Invalid runner capacity");
  if (
    ceiling !== undefined &&
    (!Number.isSafeInteger(ceiling) || ceiling < 1 || ceiling > 16 || capacity > ceiling)
  )
    throw new Error("Invalid runner capacity ceiling");
  if (
    conversations !== undefined &&
    (!Number.isSafeInteger(conversations) || conversations < 0 || conversations > 16)
  )
    throw new Error("Invalid runner conversation capacity");
  const { runner, runnerCapacity } = q.t;
  const stored = yield* q.one(
    q.orm
      .select({
        capacity: runnerCapacity.capacity,
        ceiling: runnerCapacity.ceiling,
        conversation: runnerCapacity.conversation,
        desired: runnerCapacity.desired,
        isolation: runner.isolation,
      })
      .from(sql`(SELECT 1) AS report`)
      .leftJoin(runner, eq(runner.id, runnerId))
      .leftJoin(runnerCapacity, eq(runnerCapacity.runnerId, runnerId)),
  );
  const issueVm = stored?.isolation === "issue_vm";
  const desired = issueVm ? { desired: 1 } : {};
  if (
    stored?.capacity !== capacity ||
    stored.ceiling !== (ceiling ?? null) ||
    stored.conversation !== (conversations ?? null) ||
    (issueVm && stored.desired !== 1)
  )
    yield* q.exec(
      q.orm
        .insert(runnerCapacity)
        .values({
          runnerId,
          capacity,
          ceiling: ceiling ?? null,
          conversation: conversations ?? null,
          ...desired,
        })
        .onConflictDoUpdate({
          target: runnerCapacity.runnerId,
          set: {
            capacity: sql`excluded.capacity`,
            ceiling: sql`excluded.ceiling`,
            conversation: sql`excluded.conversation`,
            ...desired,
          },
        }),
    );
  if (issueVm) return 1;
  if (ceiling === undefined) return undefined;
  const row = yield* q.one(
    q.orm
      .select({ desired: runnerCapacity.desired })
      .from(runnerCapacity)
      .where(eq(runnerCapacity.runnerId, runnerId)),
  );
  return Math.min(row?.desired ?? ceiling, ceiling);
}

/**
 * recordRunnerCapacity's queries: `woke` says the caller emits job ready once they commit, as
 * the wrapper does.
 */
export function* recordRunnerCapacityWakingSteps(
  q: Q,
  runnerId: string,
  capacity: number,
  ceiling: number | undefined,
  conversations: number | undefined,
  now: number,
): Steps<{ concurrency: number | undefined; woke: boolean }> {
  const before = yield* runnerOccupancyCapacitySteps(q, runnerId);
  const concurrency = yield* recordRunnerCapacitySteps(
    q,
    runnerId,
    capacity,
    ceiling,
    conversations,
  );
  const woke =
    (yield* runnerOccupancyCapacitySteps(q, runnerId)) > before &&
    (yield* wakeRunnerSlotWaitsSteps(q, runnerId, now));
  return { concurrency, woke };
}

export async function recordRunnerCapacity(
  store: Db,
  runnerId: string,
  capacity: number,
  ceiling?: number,
  conversations?: number,
  now = Date.now(),
): Promise<number | undefined> {
  const before = await store.run((q) => runnerOccupancyCapacitySteps(q, runnerId));
  const result = await store.run((q) =>
    recordRunnerCapacitySteps(q, runnerId, capacity, ceiling, conversations),
  );
  if ((await store.run((q) => runnerOccupancyCapacitySteps(q, runnerId))) > before)
    await wakeRunnerSlotWaits(store, runnerId, now);
  return result;
}

export class RunnerConcurrencyError extends Error {}

type RunnerConcurrencyInput = {
  runnerId: string;
  workspaceId: string;
  userId: string;
  concurrency: number;
  now: number;
};

/** Stores the concurrency an admin chose, from 1 up to the ceiling the runner reported. */
export function* setRunnerConcurrencySteps(q: Q, input: RunnerConcurrencyInput) {
  const { runner, runnerCapacity } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ ceiling: runnerCapacity.ceiling, isolation: runner.isolation })
      .from(runner)
      .leftJoin(runnerCapacity, eq(runnerCapacity.runnerId, runner.id))
      .where(
        and(
          eq(runner.id, input.runnerId),
          eq(runner.workspaceId, input.workspaceId),
          isNull(runner.revokedAt),
        ),
      ),
  );
  if (!row) throw new Error("Runner is unavailable.");
  if (row.isolation === "issue_vm")
    throw new RunnerConcurrencyError("An issue VM runs one item at a time.");
  if (row.ceiling === null)
    throw new RunnerConcurrencyError(
      "Update this runner to set its concurrency from Paws. It uses its config value until then.",
    );
  if (
    !Number.isSafeInteger(input.concurrency) ||
    input.concurrency < 1 ||
    input.concurrency > row.ceiling
  )
    throw new RunnerConcurrencyError(
      `Concurrency must be from 1 to ${row.ceiling}, the limit set on the host.`,
    );
  yield* q.exec(
    q.orm
      .update(runnerCapacity)
      .set({ desired: input.concurrency })
      .where(eq(runnerCapacity.runnerId, input.runnerId)),
  );
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId: input.workspaceId,
    userId: input.userId,
    action: "runner.concurrency",
    subject: input.runnerId,
    now: input.now,
  });
}

/** A runner slot the scheduler reserved for an item resuming on its pinned runner. */
export type PinnedSlot = { runnerId: string; order: number };

const reservingJobs = (q: Q) => inArray(q.t.job.queue, ["run.resume", "run.reverify"]);

/** True when the payload holds a reservation; a JSON null counts as none on both dialects. */
const holdsPinnedSlot = (q: Q) => isNotNull(jsonField(q.t.job.payload, "pinnedSlot"));

const withoutPinnedSlot = (q: Q): SQL => sql`${q.t.job.payload} - 'pinnedSlot'`;

/**
 * Saves the slots the scheduler reserved this tick on the pending resume and reverify jobs that
 * wait for them, and releases every other reservation those jobs held.
 */
export function* savePinnedSlotsSteps(q: Q, slots: ReadonlyMap<number, PinnedSlot>) {
  const { job } = q.t;
  yield* q.exec(
    q.orm
      .update(job)
      .set({ payload: withoutPinnedSlot(q) })
      .where(
        and(
          eq(job.status, "pending"),
          reservingJobs(q),
          holdsPinnedSlot(q),
          notInArray(job.id, [...slots.keys()]),
        ),
      ),
  );
  for (const [id, slot] of slots) {
    const text = JSON.stringify(slot);
    yield* q.exec(
      q.orm
        .update(job)
        .set({
          payload: sql`jsonb_set(${job.payload},'{pinnedSlot}',${text}::text::jsonb)`,
        })
        .where(
          and(
            eq(job.id, id),
            eq(job.status, "pending"),
            sql`${job.payload}->'pinnedSlot' IS DISTINCT FROM ${text}::text::jsonb`,
          ),
        ),
    );
  }
}

/** Releases the item's reservation once its run is placed. */
export function* releasePinnedSlotSteps(q: Q, itemId: string) {
  const { job } = q.t;
  yield* q.exec(
    q.orm
      .update(job)
      .set({ payload: withoutPinnedSlot(q) })
      .where(
        and(
          reservingJobs(q),
          inArray(job.status, ["pending", "running"]),
          eq(jsonField(job.payload, "itemId"), itemId),
          holdsPinnedSlot(q),
        ),
      ),
  );
}

export async function releasePinnedSlot(store: Db, itemId: string): Promise<void> {
  await store.run((q) => releasePinnedSlotSteps(q, itemId));
}

/**
 * Slots on the runner reserved for other items that resume there. An item that holds a
 * reservation itself only yields to the reservations ranked ahead of its own.
 */
export function* pinnedSlotsReservedSteps(q: Q, runnerId: string, itemId: string, now: number) {
  const { job } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        itemId: jsonField(job.payload, "itemId"),
        runnerId: jsonField(job.payload, "pinnedSlot", "runnerId"),
        slotOrder: num(jsonField(job.payload, "pinnedSlot", "order")),
      })
      .from(job)
      .where(
        and(
          reservingJobs(q),
          holdsPinnedSlot(q),
          or(
            eq(job.status, "pending"),
            and(eq(job.status, "running"), or(isNull(job.lockedUntil), gt(job.lockedUntil, now))),
          ),
        ),
      )
      .orderBy(asc(job.id)),
  );
  const own = rows.find((row) => row.itemId === itemId && row.runnerId === runnerId)?.slotOrder;
  const onRunner = (yield* schedulerRunnerSlotsSteps(q, now)).filter(
    (row) => row.runnerId === runnerId,
  );
  const ownAdmission = onRunner.find((row) => row.itemId === itemId)?.jobId;
  const admitted = onRunner.filter(
    (row) => row.itemId !== itemId && (ownAdmission === undefined || row.jobId < ownAdmission),
  );
  return new Set([
    ...admitted.map((row) => row.itemId),
    ...rows
      .filter(
        (row) =>
          row.itemId !== itemId &&
          row.runnerId === runnerId &&
          (own === undefined || row.slotOrder < own),
      )
      .map((row) => row.itemId),
  ]).size;
}

export async function pinnedSlotsReserved(
  store: Db,
  runnerId: string,
  itemId: string,
  now: number,
): Promise<number> {
  return store.run((q) => pinnedSlotsReservedSteps(q, runnerId, itemId, now));
}

export function* runnerCancelPendingSteps(q: Q, runnerId: string) {
  const w = alias(q.t.runnerWork, "w");
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(w)
      .where(and(eq(w.runnerId, runnerId), teardownUnresolved))
      .limit(1),
  );
  return row !== undefined;
}

export async function runnerCancelPending(store: Db, runnerId: string): Promise<boolean> {
  return store.run((q) => runnerCancelPendingSteps(q, runnerId));
}

export function* runTeardownOwnerSteps(q: Q, runId: string) {
  const w = alias(q.t.runnerWork, "w");
  const row = yield* q.one(
    q.orm
      .select({ runnerId: w.runnerId })
      .from(w)
      .where(and(eq(w.runId, runId), teardownUnresolved)),
  );
  return row?.runnerId ?? null;
}

/** The conversation slots a runner offers. */
function* conversationLimitSteps(q: Q, runnerId: string) {
  const { runnerCapacity } = q.t;
  const capacity = yield* q.one(
    q.orm
      .select({ limit: runnerCapacity.conversation })
      .from(runnerCapacity)
      .where(eq(runnerCapacity.runnerId, runnerId)),
  );
  return capacity?.limit ?? 0;
}

/** Read-only admission check. Helpers share one runtime slot, independently of work capacity.
 * A foreground helper may replace unfinished grouping, but only its dispatch may fence it. */
export function* runnerHelperAvailabilitySteps(
  q: Q,
  runnerId: string,
  now: number,
  foreground: boolean,
  conversation = false,
  purpose?: string,
) {
  const { runnerHelper } = q.t;
  if (conversation) {
    const limit = yield* conversationLimitSteps(q, runnerId);
    const inUse = yield* conversationsInUseSteps(q, [runnerId], now);
    return {
      available: (inUse.get(runnerId) ?? 0) < limit,
      preempts: false,
      held: false,
    };
  }
  const rows = yield* q.all(
    q.orm
      .select({
        envelope: jsonText(runnerHelper.envelope),
        result: jsonText(runnerHelper.result) as SQL<string | null>,
      })
      .from(runnerHelper)
      .where(
        and(
          eq(runnerHelper.runnerId, runnerId),
          isNull(runnerHelper.endedAt),
          gt(runnerHelper.expiresAt, now),
          laneHelperSql(q, "runner_helper", now),
        ),
      ),
  );
  const maintenance = rows.filter((row) => {
    const envelope = JSON.parse(row.envelope) as { payload: string };
    const command = JSON.parse(Buffer.from(envelope.payload, "base64url").toString("utf8")) as {
      type: string;
      purpose?: string;
    };
    return (
      foreground &&
      row.result === null &&
      command.type === "helper" &&
      command.purpose === "finding_groups"
    );
  }).length;
  const { occupied, capacity } = yield* runnerOccupancySteps(q, runnerId, now);
  const held = rows.length > maintenance || (yield* runnerSignInWaitingSteps(q, runnerId, now));
  const slotless = purpose === "classify" || purpose === "select_repository";
  return {
    available: !held && (slotless || occupied < capacity),
    preempts: maintenance > 0,
    held,
  };
}

export async function runnerHelperAvailability(
  store: Db,
  runnerId: string,
  now: number,
  foreground: boolean,
  conversation = false,
) {
  return store.run((q) =>
    runnerHelperAvailabilitySteps(q, runnerId, now, foreground, conversation),
  );
}

export function* runnerSignInWaitingSteps(q: Q, runnerId: string, now: number) {
  const { runnerCommand, runnerLogin } = q.t;
  const signIn = yield* q.one(
    q.orm
      .select({ id: runnerCommand.id })
      .from(runnerCommand)
      .innerJoin(runnerLogin, eq(runnerLogin.id, runnerCommand.id))
      .where(
        and(
          eq(runnerCommand.runnerId, runnerId),
          eq(runnerCommand.kind, "login"),
          gt(runnerCommand.expiresAt, now),
          inArray(runnerLogin.state, ["starting", "waiting"]),
        ),
      )
      .limit(1),
  );
  return signIn !== undefined;
}

export function* openSessionHelperSteps(q: Q, sessionId: string, generation: number, now: number) {
  const { runnerHelper } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: runnerHelper.id })
      .from(runnerHelper)
      .where(
        and(
          eq(runnerHelper.sessionId, sessionId),
          eq(runnerHelper.sessionGeneration, generation),
          inArray(runnerHelper.purpose, ["classify", "select_repository"]),
          isNull(runnerHelper.endedAt),
          gt(runnerHelper.expiresAt, now),
        ),
      )
      .limit(1),
  );
  return row ?? null;
}

export function* runnerHelperAcknowledgedSteps(q: Q, id: string) {
  const { runnerHelper } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ acknowledgedAt: runnerHelper.acknowledgedAt })
      .from(runnerHelper)
      .where(eq(runnerHelper.id, id)),
  );
  return row?.acknowledgedAt != null;
}

/** Foreground session helpers fence unfinished maintenance work before taking its slot.
 * The runner renews helper authority before continuing, so the old turn is stopped before the next helper starts. */
export function* yieldFindingGroupHelpersSteps(q: Q, runnerId: string, now: number) {
  const { runnerHelper, runnerExecutionUsage } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: runnerHelper.id, envelope: jsonText(runnerHelper.envelope) })
      .from(runnerHelper)
      .where(
        and(
          eq(runnerHelper.runnerId, runnerId),
          isNull(runnerHelper.endedAt),
          gt(runnerHelper.expiresAt, now),
        ),
      ),
  );
  for (const row of rows) {
    const envelope = JSON.parse(row.envelope) as { payload: string };
    const command = JSON.parse(Buffer.from(envelope.payload, "base64url").toString("utf8")) as {
      type: string;
      purpose?: string;
    };
    if (command.type !== "helper" || command.purpose !== "finding_groups") continue;
    yield* q.exec(
      q.orm
        .update(runnerHelper)
        .set({ endedAt: now })
        .where(
          and(
            eq(runnerHelper.id, row.id),
            isNull(runnerHelper.endedAt),
            isNull(runnerHelper.result),
          ),
        ),
    );
    yield* q.exec(
      q.orm
        .update(runnerExecutionUsage)
        .set({ endedAt: now, outcome: "preempted" })
        .where(
          and(
            eq(runnerExecutionUsage.commandId, row.id),
            isNull(runnerExecutionUsage.endedAt),
            exists(
              q.orm
                .select({ one: sql`1` })
                .from(runnerHelper)
                .where(and(eq(runnerHelper.id, row.id), isNotNull(runnerHelper.endedAt))),
            ),
          ),
        ),
    );
  }
}

export function* runnerConversationLaneSteps(
  q: Q,
  runnerId: string,
  now: number,
): Steps<"closed" | "full" | "free"> {
  if ((yield* conversationLimitSteps(q, runnerId)) <= 0) return "closed";
  return (yield* runnerHelperAvailabilitySteps(q, runnerId, now, true, true)).available
    ? "free"
    : "full";
}

export function* unfinishedConversationHelpersSteps(q: Q) {
  const { runnerHelper } = q.t;
  return yield* q.all(
    q.orm
      .select({
        id: runnerHelper.id,
        sessionId: runnerHelper.sessionId,
        envelope: jsonText(runnerHelper.envelope),
        result: jsonText(runnerHelper.result) as SQL<string | null>,
        expiresAt: runnerHelper.expiresAt,
      })
      .from(runnerHelper)
      .where(and(eq(runnerHelper.purpose, "conversation"), isNull(runnerHelper.endedAt))),
  );
}

export function* conversationsInUseSteps(
  q: Q,
  runnerIds: readonly string[],
  now: number,
): Steps<Map<string, number>> {
  if (runnerIds.length === 0) return new Map();
  const { runnerHelper: helper } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ runnerId: helper.runnerId, used: count() })
      .from(helper)
      .where(
        and(
          inArray(helper.runnerId, [...runnerIds]),
          isNull(helper.endedAt),
          gt(helper.expiresAt, now),
          sql`NOT ${workHelperSql(q, "runner_helper")}`,
        ),
      )
      .groupBy(helper.runnerId),
  );
  return new Map(rows.map((row) => [row.runnerId, row.used]));
}
