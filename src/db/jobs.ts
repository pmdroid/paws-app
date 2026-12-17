import { journalCaught } from "../journal";
import {
  and,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  like,
  lt,
  lte,
  ne,
  notExists,
  or,
  sql as drizzleSql,
  type SQL,
} from "drizzle-orm";
import { randomUUID } from "node:crypto";
import {
  DEFAULT_BACKOFF_BASE_MS,
  DEFAULT_BACKOFF_CAP_MS,
  DEFAULT_LEASE_MS,
  errorSummary,
  isMergeWork,
  JOB_KIND,
  MERGE_WORK,
  retryAfterMs,
  retryBackoffMs,
} from "../core";
import { afterCommit, type Db, type Q, type Steps } from "./db";
import { liveInstancesSteps, roleRunsJobs } from "./instances";
import { journal } from "./journal";
import { jsonField, jsonFromText, jsonText } from "./json-text";

export const JOB_STATUSES = ["pending", "running", "done", "dead", "cancelled"] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export type NewJob = {
  queue: string;
  payload?: unknown;
  jobKey?: string;
  priority?: number;
  runAt?: number;
  maxAttempts?: number;
  recurringEveryMs?: number;
  /** Clock injection for tests. Defaults to Date.now(). */
  now?: number;
};

export type Job = {
  id: number;
  /** Immutable identity of this use of a durable logical job row. */
  activationId: number;
  queue: string;
  jobKey: string | null;
  payload: unknown;
  priority: number;
  runAt: number;
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  lockedBy: string | null;
  lockedUntil: number | null;
  lastError: string | null;
  createdAt: number;
  finishedAt: number | null;
  recurringEveryMs: number | null;
  fireCount: number;
};

type JobRow = Q["t"]["job"]["$inferSelect"];

export type ClaimOptions = {
  workerId?: string;
  leaseMs?: number;
  now?: number;
  /** When set, only these queues are eligible. An empty list claims nothing. */
  queues?: readonly string[];
  mergeParallel?: number;
  observeFairShare?: (state: FairShare) => void;
};

type FairShare = { holding: number; share: number; workers: number; heldBack: boolean };

export const CI_HISTORY_PARALLEL = 4;

const EXCLUSIVE_QUEUES = [JOB_KIND.start, JOB_KIND.resume, JOB_KIND.reverify] as const;

function jsonTextSql(json: string, key: string): string {
  return `(${json}->>'${key}')`;
}

export function jsonItemId(json: SQL): SQL<string | null> {
  return drizzleSql`(${json}->>'itemId')`;
}

function jobItemId(q: Q): SQL<string | null> {
  return jsonItemId(drizzleSql`${q.t.job.payload}`);
}

export function itemVersionOf(payload: SQL): SQL<number | null> {
  return drizzleSql`(SELECT version FROM work_item WHERE id=${jsonItemId(payload)})`;
}

function claimable(q: Q, now: number): SQL | undefined {
  const { job } = q.t;
  return or(
    eq(job.status, "pending"),
    and(eq(job.status, "running"), or(isNull(job.lockedUntil), lte(job.lockedUntil, now))),
  );
}

function* updateLeasedSteps(
  q: Q,
  lease: Job,
  set: Partial<{ [K in keyof JobRow]: JobRow[K] | SQL }>,
  extra?: SQL,
) {
  const { job } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(job)
      .set(set)
      .where(
        and(
          eq(job.id, lease.id),
          eq(job.status, "running"),
          eq(job.lockedBy, lease.lockedBy ?? drizzleSql`NULL`),
          extra,
        ),
      )
      .returning({ id: job.id }),
  );
  return rows.length;
}

type JobReadySource = Db;

const jobReadyListeners = new Set<(db: JobReadySource) => void>();

/** Fires after a job row is inserted. The job loop wakes its claimer from this. */
export function onJobReady(listener: (db: JobReadySource) => void): () => void {
  jobReadyListeners.add(listener);
  return () => {
    jobReadyListeners.delete(listener);
  };
}

/** Wake the job loop after a wrapper ran a …Steps that inserted a job row. */
export function emitJobReady(db: JobReadySource): void {
  for (const listener of jobReadyListeners) {
    try {
      listener(db);
    } catch (error) {
      journalCaught(error, "jobs.enqueueJob.emitJobReady", null);
    }
  }
}

/** The synchronous wrapper callers use until they become async. */
function sqlLiteral(value: string): string {
  if (!/^[A-Za-z0-9._%:-]+$/.test(value)) throw new Error(`unsafe SQL literal: ${value}`);
  return `'${value}'`;
}

export function mergeLaneSql(alias: string): string {
  return `(${alias}.queue = ${sqlLiteral(MERGE_WORK.queue)} OR ${alias}.queue LIKE ${sqlLiteral(`${MERGE_WORK.queuePrefix}%`)})`;
}

function executionSql(alias: string): string {
  return `(${alias}.queue IN (${EXCLUSIVE_QUEUES.map(sqlLiteral).join(", ")}))`;
}

/**
 * Shared by the claim and by the health check, over `job AS candidate`.
 *
 * Queued starts and restarts need the scheduler's reservation. A start parked for a runner
 * slot already began, so it is claimed again without a new reservation (PAS-898). Jobs for
 * the same item cannot hold overlapping leases, and no more merge jobs of one merge lane than
 * `mergeParallel` can. Other items run independently.
 */
function claimWhere(
  q: Q,
  now: number,
  queues?: readonly string[],
  mergeParallel = 1,
  due = true,
): SQL {
  const raw = drizzleSql.raw;
  const itemId = `COALESCE(${jsonTextSql("candidate.payload", "itemId")}, '')`;
  const heldItemId = `COALESCE(${jsonTextSql("held.payload", "itemId")},'')`;
  const needsReservation = `((candidate.queue = ${sqlLiteral(JOB_KIND.start)}
  AND (${jsonTextSql("candidate.payload", "capacityWait")} IS NULL OR EXISTS
    (SELECT 1 FROM work_item mine WHERE mine.id=${itemId} AND mine.state='queued'))) OR
  (candidate.queue = ${sqlLiteral(JOB_KIND.resume)} AND EXISTS
    (SELECT 1 FROM work_item mine WHERE mine.id=${itemId} AND mine.state='queued')))`;
  const reservation = `EXISTS (SELECT 1 FROM scheduler_admission a JOIN work_item mine ON mine.id=a.item_id
  WHERE a.item_id=${itemId} AND a.job_id=candidate.id AND mine.state='queued' AND mine.cancel_requested=0
  AND NOT EXISTS(SELECT 1 FROM run live WHERE live.item_id=mine.id AND live.status IN ('active','provisioning')))`;
  const sameLane = `EXISTS (SELECT 1 FROM merge_queue_entry place JOIN work_item placed ON placed.id = place.item_id
      WHERE place.item_id = ${heldItemId}
        AND placed.state = 'merge_queue' AND placed.cancel_requested = 0
        AND place.lane = COALESCE((SELECT own.lane FROM merge_queue_entry own WHERE own.item_id = ${itemId}), ''))
    AND NOT (EXISTS (SELECT 1 FROM work_item_repository mine
    JOIN work_item_repository other ON other.item_id = ${heldItemId}
    WHERE mine.item_id = ${itemId}
      AND (lower(mine.owner) != lower(other.owner) OR lower(mine.repo) != lower(other.repo))))`;
  const queueFilter =
    queues === undefined
      ? drizzleSql``
      : drizzleSql` AND candidate.queue IN (${drizzleSql.join(
          queues.map((queue) => drizzleSql`${queue}`),
          drizzleSql`, `,
        )})`;
  return drizzleSql`${due ? drizzleSql`candidate.run_at <= ${now}` : drizzleSql`true`}${queueFilter}
    AND (candidate.status = 'pending' OR (candidate.status = 'running' AND (candidate.locked_until IS NULL OR candidate.locked_until <= ${now})))
    AND NOT (${raw(needsReservation)} AND NOT (${raw(reservation)}))
    AND NOT (${raw(mergeLaneSql("candidate"))} AND (SELECT count(*) FROM job held WHERE held.id != candidate.id AND held.status = 'running'
      AND (held.locked_until IS NULL OR held.locked_until > ${now}) AND ${raw(mergeLaneSql("held"))}
      AND ${raw(sameLane)}) >= ${Math.max(1, Math.floor(mergeParallel))})
    AND NOT (candidate.queue = ${JOB_KIND.ciHistory} AND (SELECT count(*) FROM job held
      WHERE held.queue = ${JOB_KIND.ciHistory} AND held.status = 'running'
      AND (held.locked_until IS NULL OR held.locked_until > ${now})) >= ${CI_HISTORY_PARALLEL})
    AND NOT (${raw(executionSql("candidate"))} AND EXISTS (SELECT 1 FROM job held WHERE held.id != candidate.id AND held.status = 'running'
      AND (held.locked_until IS NULL OR held.locked_until > ${now}) AND (${raw(executionSql("held"))} OR ${raw(mergeLaneSql("held"))})
      AND ${raw(heldItemId)} = ${raw(itemId)}))`;
}

export function* actionableDueSteps(q: Q, now: number) {
  const row = yield* q.one(
    q.orm
      .select({
        count: drizzleSql<number>`count(*)`.mapWith(Number),
        oldest: drizzleSql<number | null>`min(candidate.run_at)`.mapWith(Number),
      })
      .from(drizzleSql`job AS candidate`)
      .where(claimWhere(q, now)),
  );
  return { count: row?.count ?? 0, oldestRunAt: row?.oldest ?? null };
}

/** Due work the loop could claim right now. A start without a reservation is not included. */
export async function actionableDue(
  store: Db,
  now: number,
): Promise<{ count: number; oldestRunAt: number | null }> {
  return store.run((q) => actionableDueSteps(q, now));
}

function* insertJobRowSteps(q: Q, input: NewJob, skipDuplicateKey: boolean) {
  const { job } = q.t;
  const now = input.now ?? Date.now();
  const payload = input.payload ?? {};
  const insert = q.orm.insert(job).values({
    queue: input.queue,
    jobKey: input.jobKey ?? null,
    payload,
    priority: input.priority ?? 5,
    runAt: input.runAt ?? now,
    maxAttempts: input.maxAttempts ?? 10,
    createdAt: now,
    recurringEveryMs: input.recurringEveryMs ?? null,
    itemVersion: itemVersionOf(jsonFromText(JSON.stringify(payload))),
  });
  const row = yield* q.one(
    (skipDuplicateKey ? insert.onConflictDoNothing({ target: job.jobKey }) : insert).returning({
      id: job.id,
    }),
  );
  return row?.id;
}

export function* enqueueJobSteps(q: Q, input: NewJob) {
  const id = yield* insertJobRowSteps(q, input, false);
  if (id === undefined) {
    throw new Error("enqueueJob did not return an id");
  }
  return id;
}

/** Insert in the same transaction as the state change that needs the work. */
export async function enqueueJob(store: Db, job: NewJob): Promise<number> {
  const id = await store.transaction((q) => enqueueJobSteps(q, job));
  emitJobReady(store);
  return id;
}

/**
 * Return the open row for this key when one exists. A finished key cannot be
 * inserted again while its row is kept (`job_key` is unique; a done or cancelled
 * one-off job is pruned a week after it finishes), so the existing id is returned
 * and the caller keeps the original row. `inserted` says whether this call added
 * the row.
 */
export function* enqueueJobOnceSteps(q: Q, job: NewJob) {
  if (job.jobKey === undefined) return { id: yield* enqueueJobSteps(q, job), inserted: true };
  const existing = yield* findByKeySteps(q, job.jobKey);
  if (existing) return { id: existing.id, inserted: false };
  const id = yield* insertJobRowSteps(q, job, true);
  if (id !== undefined) return { id, inserted: true };
  const saved = yield* findByKeySteps(q, job.jobKey);
  if (!saved) throw new Error("enqueueJobOnce found no job for its key");
  return { id: saved.id, inserted: false };
}

export async function enqueueJobOnce(store: Db, job: NewJob): Promise<number> {
  const { id, inserted } = await store.transaction((q) => enqueueJobOnceSteps(q, job));
  if (inserted) emitJobReady(store);
  return id;
}

export async function shortenRecurringJob(store: Db, id: number, interval: number, now: number) {
  await store.run((q) => {
    const { job } = q.t;
    return q.exec(
      q.orm
        .update(job)
        .set({
          recurringEveryMs: interval,
          runAt: drizzleSql`LEAST(${job.runAt}, ${now + interval})`,
        })
        .where(and(eq(job.id, id), gt(job.recurringEveryMs, interval))),
    );
  });
}

/**
 * Explicitly arm a recurring logical operation. Active rows retain their payload and lease;
 * terminal rows receive fresh work and version fencing. Ordinary lifetime dedupe stays separate.
 * `armed` says whether this call made a row pending.
 */
export function* reenqueueJobSteps(
  q: Q,
  input: NewJob & { jobKey: string },
  payloadFor?: (previous: Job | null) => unknown,
) {
  const { job } = q.t;
  const previous = yield* findByKeySteps(q, input.jobKey);
  if (previous && previous.queue !== input.queue)
    throw new Error("Recurring job key belongs to a different queue");
  if (previous && (previous.status === "pending" || previous.status === "running"))
    return { id: previous.id, pending: previous.status === "pending", armed: false };
  const payload = payloadFor ? payloadFor(previous) : input.payload;
  if (!previous)
    return {
      id: yield* enqueueJobSteps(q, { ...input, payload }),
      pending: true,
      armed: true,
    };
  const now = input.now ?? Date.now();
  const next = payload ?? {};
  yield* q.exec(
    q.orm
      .update(job)
      .set({
        status: "pending",
        payload: next,
        attempts: 0,
        runAt: input.runAt ?? now,
        itemVersion: itemVersionOf(jsonFromText(JSON.stringify(next))),
        activationId: drizzleSql`nextval('job_activation_seq')`,
        priority: input.priority ?? 5,
        maxAttempts: input.maxAttempts ?? 10,
        recurringEveryMs: input.recurringEveryMs ?? null,
        lockedBy: null,
        lockedUntil: null,
        lastError: null,
        finishedAt: null,
      })
      .where(eq(job.id, previous.id)),
  );
  return { id: previous.id, pending: true, armed: true };
}

export async function reenqueueJob(
  store: Db,
  job: NewJob & { jobKey: string },
  payloadFor?: (previous: Job | null) => unknown,
): Promise<{ id: number; pending: boolean }> {
  const { id, pending, armed } = await store.transaction((q) =>
    reenqueueJobSteps(q, job, payloadFor),
  );
  if (armed) emitJobReady(store);
  return { id, pending };
}

/**
 * Keep one keyed command: an open or finished row absorbs a replay, while a row its handler
 * cancelled as refused, or one that died, is armed again so a later request is checked afresh.
 */
export async function enqueueCommandJob(store: Db, job: NewJob & { jobKey: string }) {
  const armed = await store.transaction(function* (q) {
    const status = yield* jobStatusByKeySteps(q, job.jobKey);
    if (status === "cancelled" || status === "dead")
      return (yield* reenqueueJobSteps(q, job)).armed;
    return (yield* enqueueJobOnceSteps(q, job)).inserted;
  });
  if (armed) emitJobReady(store);
}

/** Make a dead job claimable again. A row another worker has re-armed or claimed is left alone. */
export function* rearmDeadJobSteps(q: Q, id: number, now = Date.now()) {
  const { job } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(job)
      .set({
        status: "pending",
        attempts: 0,
        runAt: now,
        lockedBy: null,
        lockedUntil: null,
        finishedAt: null,
      })
      .where(and(eq(job.id, id), eq(job.status, "dead")))
      .returning({ id: job.id }),
  );
  return rows.length > 0;
}

export function* getJobSteps(q: Q, id: number) {
  const row = yield* q.one(q.orm.select().from(q.t.job).where(eq(q.t.job.id, id)));
  return row === undefined ? null : mapJob(q, row);
}

export async function getJob(store: Db, id: number): Promise<Job | null> {
  return store.run((q) => getJobSteps(q, id));
}

export function* jobStatusByKeySteps(q: Q, jobKey: string) {
  const { job } = q.t;
  const row = yield* q.one(
    q.orm.select({ status: job.status }).from(job).where(eq(job.jobKey, jobKey)),
  );
  return row?.status ?? null;
}

export async function jobStatusByKey(store: Db, jobKey: string): Promise<string | null> {
  return store.run((q) => jobStatusByKeySteps(q, jobKey));
}

export function* jobRunAtByKeySteps(q: Q, jobKey: string) {
  const { job } = q.t;
  const row = yield* q.one(
    q.orm.select({ runAt: job.runAt }).from(job).where(eq(job.jobKey, jobKey)),
  );
  return row?.runAt ?? null;
}

export function* listJobsSteps(q: Q, jobKeys?: readonly string[]) {
  if (jobKeys?.length === 0) return [];
  const { job } = q.t;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(job)
      .where(jobKeys === undefined ? undefined : inArray(job.jobKey, [...jobKeys]))
      .orderBy(job.id),
  );
  return rows.map((row) => mapJob(q, row));
}

export async function listJobs(store: Db): Promise<Job[]> {
  return store.run(listJobsSteps);
}

export function* listJobsForItemsSteps(q: Q, itemIds: readonly string[]) {
  if (itemIds.length === 0) return [];
  const { job } = q.t;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(job)
      .where(inArray(jobItemId(q), [...new Set(itemIds)]))
      .orderBy(job.id),
  );
  return rows.map((row) => mapJob(q, row));
}

export function* listMergeJobsForItemsSteps(q: Q, itemIds: readonly string[]) {
  if (itemIds.length === 0) return [];
  const { job } = q.t;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(job)
      .where(
        and(
          or(eq(job.queue, MERGE_WORK.queue), like(job.queue, `${MERGE_WORK.queuePrefix}%`)),
          inArray(jobItemId(q), [...new Set(itemIds)]),
        ),
      )
      .orderBy(job.id),
  );
  return rows.map((row) => mapJob(q, row));
}

export function* nextClaimableRunAtSteps(
  q: Q,
  options: { now?: number; queues?: readonly string[] } = {},
) {
  const { job } = q.t;
  const queues = options.queues;
  if (queues !== undefined && queues.length === 0) return null;
  const now = options.now ?? Date.now();
  const row = yield* q.one(
    q.orm
      .select({ runAt: drizzleSql<number | null>`MIN(${job.runAt})`.mapWith(Number) })
      .from(job)
      .where(
        drizzleSql`${job.id} IN (SELECT candidate.id FROM job AS candidate WHERE ${claimWhere(q, now, queues, 1, false)})`,
      ),
  );
  return row?.runAt ?? null;
}

/**
 * Earliest `run_at` among rows a claim could take, or null when none exist.
 * This does not claim. The job loop sleeps until this time.
 */

/**
 * One `UPDATE … RETURNING`. Lower priority numbers run first, then earlier run_at.
 * A running row whose lease has expired is reclaimable.
 */
function claimJobQuery(q: Q, options: ClaimOptions) {
  const { job } = q.t;
  const now = options.now ?? Date.now();
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  const workerId = `${options.workerId ?? "paws"}:${randomUUID()}`;
  return q.orm
    .update(job)
    .set({
      status: "running",
      lockedBy: workerId,
      lockedUntil: now + leaseMs,
      attempts: drizzleSql`${job.attempts} + 1`,
    })
    .where(
      and(
        eq(
          job.id,
          drizzleSql`(SELECT candidate.id FROM job AS candidate WHERE ${claimWhere(q, now, options.queues, options.mergeParallel)}
          ORDER BY candidate.priority ASC, candidate.run_at ASC, candidate.id ASC LIMIT 1)`,
        ),
        lte(job.runAt, now),
        claimable(q, now),
      ),
    )
    .returning();
}

function* fairShareSteps(q: Q, workerId: string, now: number): Steps<FairShare> {
  const live = yield* liveInstancesSteps(q, now);
  const workers = 1 + live.filter(({ id, role }) => id !== workerId && roleRunsJobs(role)).length;
  const { job } = q.t;
  const counts = yield* q.one(
    q.orm
      .select({
        total: count(),
        holding:
          drizzleSql<number>`count(*) filter (where starts_with(${job.lockedBy}, ${`${workerId}:`}))`.mapWith(
            Number,
          ),
      })
      .from(job)
      .where(and(eq(job.status, "running"), gt(job.lockedUntil, now))),
  );
  const holding = counts?.holding ?? 0;
  const share = Math.ceil((counts?.total ?? 0) / workers) + 1;
  return { holding, share, workers, heldBack: holding > share };
}

export function* lockJobClaimSteps(q: Q): Steps<void> {
  yield* q.exec(
    q.orm
      .select({ lock: drizzleSql`pg_advisory_xact_lock(hashtextextended(${"job-claim"}, 0))` })
      .from(drizzleSql`(SELECT 1) AS lock_scope`),
  );
}

export function* claimNextJobSteps(q: Q, options: ClaimOptions = {}) {
  if (options.queues !== undefined && options.queues.length === 0) return null;
  return yield* q.transaction(function* (tx) {
    yield* tx.exec(
      tx.orm
        .select({ lock: drizzleSql`pg_advisory_xact_lock(hashtextextended(${"job-claim"}, 0))` })
        .from(drizzleSql`(SELECT 1) AS lock_scope`),
    );
    const now = options.now ?? Date.now();
    const observeFairShare = options.observeFairShare;
    if (observeFairShare) {
      const state = yield* fairShareSteps(tx, options.workerId ?? "paws", now);
      afterCommit(tx, () => observeFairShare(state));
      if (state.heldBack) return null;
    }
    const row = yield* tx.one(claimJobQuery(tx, { ...options, now }));
    return row === undefined ? null : mapJob(tx, row);
  });
}

export async function claimNextJob(store: Db, options: ClaimOptions = {}): Promise<Job | null> {
  return store.run((q) => claimNextJobSteps(q, options));
}

export function* completeJobSteps(q: Q, job: Job, now = Date.now()) {
  if (job.recurringEveryMs !== null) {
    return (
      (yield* updateLeasedSteps(q, job, {
        status: "pending",
        runAt: now + job.recurringEveryMs,
        attempts: 0,
        lockedBy: null,
        lockedUntil: null,
        finishedAt: null,
        lastError: null,
        fireCount: drizzleSql`${q.t.job.fireCount} + 1`,
      })) > 0
    );
  }
  const changed = yield* updateLeasedSteps(q, job, {
    status: "done",
    finishedAt: now,
    lockedBy: null,
    lockedUntil: null,
  });
  if (changed === 0) return false;
  afterCommit(q, () => journalOutcome({ ...job, status: "done" }));
  return true;
}

/** Succeeds only for the worker that holds the lease. A recurring row arms its next fire. */
export async function completeJob(store: Db, job: Job, now = Date.now()): Promise<boolean> {
  return store.run((q) => completeJobSteps(q, job, now));
}

export function* failJobSteps(
  q: Q,
  job: Job,
  error: unknown,
  options: { now?: number; baseMs?: number; capMs?: number } = {},
) {
  const now = options.now ?? Date.now();
  const message = errorSummary(error);
  if (job.recurringEveryMs !== null && job.attempts >= job.maxAttempts) {
    const changed = yield* updateLeasedSteps(q, job, {
      status: "pending",
      runAt: now + job.recurringEveryMs,
      attempts: 0,
      lockedBy: null,
      lockedUntil: null,
      finishedAt: null,
      lastError: message,
    });
    return changed > 0 ? yield* getJobSteps(q, job.id) : null;
  }
  if (job.attempts < job.maxAttempts) {
    const delay = Math.max(
      retryBackoffMs(
        job.attempts,
        options.baseMs ?? DEFAULT_BACKOFF_BASE_MS,
        options.capMs ?? DEFAULT_BACKOFF_CAP_MS,
      ),
      retryAfterMs(error) ?? 0,
    );
    const changed = yield* updateLeasedSteps(q, job, {
      status: "pending",
      runAt: now + delay,
      lockedBy: null,
      lockedUntil: null,
      lastError: message,
      itemVersion: itemVersionOf(drizzleSql`${q.t.job.payload}`),
    });
    return changed > 0 ? yield* getJobSteps(q, job.id) : null;
  }
  const changed = yield* updateLeasedSteps(q, job, {
    status: "dead",
    finishedAt: now,
    lockedBy: null,
    lockedUntil: null,
    lastError: message,
  });
  if (changed === 0) return null;
  afterCommit(q, () => journalOutcome({ ...job, status: "dead", lastError: message }));
  return yield* getJobSteps(q, job.id);
}

export async function failJob(
  store: Db,
  job: Job,
  error: unknown,
  options: { now?: number; baseMs?: number; capMs?: number } = {},
): Promise<Job | null> {
  return store.run((q) => failJobSteps(q, job, error, options));
}

export function* recordReviewerFaultSteps(
  q: Q,
  job: Job,
  failure: { agent: string; model: string; message: string },
) {
  yield* updateLeasedSteps(q, job, {
    payload: drizzleSql`${q.t.job.payload} || ${jsonFromText(JSON.stringify({ reviewerFailure: failure }))}`,
  });
}

export function* releaseJobKeySteps(q: Q, job: Job) {
  return (yield* updateLeasedSteps(q, job, { jobKey: null })) > 0;
}

export function* isJobCurrentSteps(q: Q, job: Job) {
  const current = yield* getJobSteps(q, job.id);
  return (
    current?.status === "running" &&
    current.lockedBy === job.lockedBy &&
    current.activationId === job.activationId
  );
}

export function* hasLiveJobSteps(q: Q, itemId: string, now: number, exceptJobId?: number) {
  const { job } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ one: drizzleSql`1` })
      .from(job)
      .where(
        and(
          eq(job.status, "running"),
          gt(job.lockedUntil, now),
          eq(jobItemId(q), itemId),
          ne(job.id, exceptJobId ?? -1),
        ),
      ),
  );
  return row !== undefined;
}

/** Whether a claimed job with an unexpired lease, other than `exceptJobId`, is working on the item. */

export function* pendingItemJobSteps(q: Q, queue: string, itemId: string) {
  const { job } = q.t;
  const row = yield* q.one(
    q.orm
      .select()
      .from(job)
      .where(and(eq(job.queue, queue), eq(job.status, "pending"), eq(jobItemId(q), itemId))),
  );
  return row === undefined ? null : mapJob(q, row);
}

export function* hasOpenItemJobSteps(q: Q, queue: string, itemId: string, exceptJobId?: number) {
  const { job } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ one: drizzleSql`1` })
      .from(job)
      .where(
        and(
          ...(exceptJobId === undefined ? [] : [ne(job.id, exceptJobId)]),
          eq(job.queue, queue),
          inArray(job.status, ["pending", "running"]),
          eq(jobItemId(q), itemId),
        ),
      )
      .limit(1),
  );
  return row !== undefined;
}

export function* newerReverifyPayloadsSteps(q: Q, itemId: string, jobId: number, target: object) {
  const { job, workItem } = q.t;
  const forItem = and(eq(job.queue, JOB_KIND.reverify), eq(jobItemId(q), itemId));
  const stamp = drizzleSql`${job.payload} || ${jsonFromText(JSON.stringify({ reverifyTarget: target }))}`;
  const unstamped = and(
    eq(job.status, "pending"),
    isNull(jsonField(job.payload, "reverifyTarget")),
  );
  yield* q.exec(q.orm.update(job).set({ payload: stamp }).where(and(forItem, unstamped)));
  const rows = yield* q.all(
    q.orm
      .select({ payload: jsonText(job.payload) })
      .from(job)
      .innerJoin(workItem, eq(workItem.id, jobItemId(q)))
      .where(
        and(
          forItem,
          gt(job.id, jobId),
          inArray(job.status, ["pending", "running"]),
          or(isNull(job.itemVersion), eq(job.itemVersion, workItem.version)),
        ),
      ),
  );
  return rows.map((row) => JSON.parse(row.payload) as Record<string, unknown>);
}

export function* cancelItemPendingJobsSteps(q: Q, itemId: string, now: number) {
  const { job } = q.t;
  yield* q.exec(
    q.orm
      .update(job)
      .set({ status: "cancelled", finishedAt: now })
      .where(and(eq(job.status, "pending"), eq(jobItemId(q), itemId))),
  );
}

export function* deleteIdleQueueJobsSteps(q: Q, queuePrefix: string) {
  const { job } = q.t;
  yield* q.exec(
    q.orm.delete(job).where(and(like(job.queue, `${queuePrefix}%`), ne(job.status, "running"))),
  );
}

export function* extendJobLeaseSteps(q: Q, job: Job, now: number, leaseMs: number) {
  return (yield* updateLeasedSteps(q, job, { lockedUntil: now + leaseMs })) > 0;
}

export function* extendJobLeasesSteps(q: Q, leases: readonly Job[], now: number, leaseMs: number) {
  if (leases.length === 0) return [];
  const { job } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(job)
      .set({ lockedUntil: now + leaseMs })
      .where(
        and(
          eq(job.status, "running"),
          or(
            ...leases.map((lease) =>
              and(
                eq(job.id, lease.id),
                eq(job.lockedBy, lease.lockedBy ?? drizzleSql`NULL`),
                eq(job.activationId, lease.activationId),
              ),
            ),
          ),
        ),
      )
      .returning({ id: job.id }),
  );
  return rows.map((row) => row.id);
}

export function extendJobLease(
  store: Db,
  job: Job,
  now: number,
  leaseMs: number,
): Promise<boolean> {
  return store.run((q) => extendJobLeaseSteps(q, job, now, leaseMs));
}

export function* parkLeasedJobSteps(
  q: Q,
  job: Job,
  input: { runAt: number; payload: unknown; attempts: number; now: number },
) {
  const { runAt } = q.t.job;
  const earlier = drizzleSql`LEAST(${runAt}, ${input.runAt})`;
  return (
    (yield* updateLeasedSteps(
      q,
      job,
      {
        status: "pending",
        runAt: drizzleSql`CASE WHEN ${runAt} > ${job.runAt} THEN ${earlier} ELSE ${input.runAt} END`,
        attempts: Math.max(0, input.attempts),
        lockedBy: null,
        lockedUntil: null,
        payload: input.payload,
        itemVersion: itemVersionOf(drizzleSql`${q.t.job.payload}`),
      },
      gt(q.t.job.lockedUntil, input.now),
    )) > 0
  );
}

export async function parkLeasedJob(
  store: Db,
  job: Job,
  input: { runAt: number; payload: unknown; attempts: number; now: number },
): Promise<boolean> {
  return store.run((q) => parkLeasedJobSteps(q, job, input));
}

export function* retryLeasedJobSteps(
  q: Q,
  job: Job,
  runAt: number,
  error: unknown,
  attempts = job.attempts,
  payload?: unknown,
) {
  return (
    (yield* updateLeasedSteps(q, job, {
      status: "pending",
      runAt,
      attempts,
      lockedBy: null,
      lockedUntil: null,
      lastError: errorSummary(error),
      ...(payload === undefined ? {} : { payload }),
      itemVersion: itemVersionOf(drizzleSql`${q.t.job.payload}`),
    })) > 0
  );
}

export async function retryLeasedJob(
  store: Db,
  job: Job,
  runAt: number,
  error: string,
): Promise<boolean> {
  return store.run((q) => retryLeasedJobSteps(q, job, runAt, error));
}

export function* noteJobErrorSteps(q: Q, id: number, error: unknown) {
  yield* q.exec(
    q.orm
      .update(q.t.job)
      .set({ lastError: errorSummary(error) })
      .where(eq(q.t.job.id, id)),
  );
}

type CancelOpenJobsInput = {
  reason: string;
  now?: number;
  exceptId?: number;
  itemId?: string;
  mergeLane?: boolean;
};

export function* cancelOpenJobsSteps(q: Q, input: CancelOpenJobsInput) {
  const { job } = q.t;
  const now = input.now ?? Date.now();
  const itemId = input.itemId ?? null;
  const merge = input.mergeLane === true ? 1 : 0;
  const exceptId = input.exceptId ?? null;
  if (itemId === null && merge === 0) return 0;
  const rows = yield* q.all(
    q.orm
      .update(job)
      .set({
        status: "cancelled",
        lastError: input.reason,
        lockedBy: null,
        lockedUntil: null,
        finishedAt: now,
      })
      .where(
        and(
          inArray(job.status, ["pending", "running"]),
          ne(job.queue, "core.command"),
          exceptId === null ? undefined : ne(job.id, exceptId),
          or(
            itemId === null ? undefined : eq(jobItemId(q), itemId),
            merge === 1 ? drizzleSql.raw(mergeLaneSql("job")) : undefined,
          ),
        ),
      )
      .returning(),
  );
  afterCommit(q, () => {
    for (const row of rows) journalOutcome(mapJob(q, row));
  });
  return rows.length;
}

/**
 * Cancel open jobs for an item, the global merge lane, or the union of both scopes.
 * `itemId` alone cancels only that item; `mergeLane: true` includes every item's merge work.
 * Cancelling a job does not resolve a remote merge outcome or clear its durable marker.
 * `core.command` rows are left for the drain that is applying the command.
 */
export async function cancelOpenJobs(store: Db, input: CancelOpenJobsInput): Promise<number> {
  return store.run((q) => cancelOpenJobsSteps(q, input));
}

/** Item jobs journal every outcome. Any job that goes dead journals, so none dies unseen. */
function journalOutcome(job: Job): void {
  if (
    job.status !== "dead" &&
    !(EXCLUSIVE_QUEUES as readonly string[]).includes(job.queue) &&
    !isMergeWork(job.queue)
  )
    return;
  const payload = job.payload as { itemId?: unknown } | null;
  const field = job.status === "done" ? "after_error" : job.status === "dead" ? "error" : null;
  const error =
    field && job.lastError !== null
      ? ` ${field}=${errorSummary(job.lastError).replace(/\s+/g, " ").slice(0, 200)}`
      : "";
  journal(
    `job ${job.id} ${job.queue} ${job.status} item=${String(payload?.itemId ?? "-")} attempts=${job.attempts}/${job.maxAttempts}${error}`,
  );
}

function* findByKeySteps(q: Q, jobKey: string) {
  const row = yield* q.one(q.orm.select().from(q.t.job).where(eq(q.t.job.jobKey, jobKey)));
  return row ? mapJob(q, row) : null;
}

function mapJob(q: Q, row: JobRow): Job {
  return {
    id: row.id,
    activationId: row.activationId,
    queue: row.queue,
    jobKey: row.jobKey,
    payload: row.payload,
    priority: row.priority,
    runAt: row.runAt,
    status: row.status as JobStatus,
    attempts: row.attempts,
    maxAttempts: row.maxAttempts,
    lockedBy: row.lockedBy,
    lockedUntil: row.lockedUntil,
    lastError: row.lastError,
    createdAt: row.createdAt,
    finishedAt: row.finishedAt,
    recurringEveryMs: row.recurringEveryMs,
    fireCount: row.fireCount,
  };
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function* jobVersionCurrentSteps(q: Q, job: Pick<Job, "id" | "activationId">) {
  const { job: jobTable, workItem } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ expected: jobTable.itemVersion, current: workItem.version })
      .from(jobTable)
      .leftJoin(workItem, eq(workItem.id, jobItemId(q)))
      .where(and(eq(jobTable.id, job.id), eq(jobTable.activationId, job.activationId))),
  );
  return row !== undefined && (row.expected === null || row.expected === row.current);
}

/** The item's version when this job was created, checked before starting side effects. */
export async function jobVersionCurrent(
  store: Db,
  job: Pick<Job, "id" | "activationId">,
): Promise<boolean> {
  return store.run((q) => jobVersionCurrentSteps(q, job));
}

export function* latestItemJobIdSteps(
  q: Q,
  itemId: string,
  queues: readonly string[],
  statuses: readonly string[],
) {
  const { job } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: job.id })
      .from(job)
      .where(
        and(
          inArray(job.status, [...statuses]),
          inArray(job.queue, [...queues]),
          eq(jobItemId(q), itemId),
        ),
      )
      .orderBy(desc(job.id))
      .limit(1),
  );
  return row?.id ?? null;
}

export function* itemJobRunningSteps(q: Q, queue: string, itemId: string) {
  const { job } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ one: drizzleSql`1` })
      .from(job)
      .where(and(eq(job.queue, queue), eq(job.status, "running"), eq(jobItemId(q), itemId)))
      .limit(1),
  );
  return row !== undefined;
}

export function* queuedModelWaitsSteps(q: Q) {
  const { job, workItem } = q.t;
  return yield* q.all(
    q.orm
      .select({ payload: job.payload })
      .from(job)
      .innerJoin(workItem, eq(workItem.id, jobItemId(q)))
      .where(
        and(
          eq(workItem.state, "queued"),
          eq(workItem.cancelRequested, 0),
          or(isNull(job.itemVersion), eq(job.itemVersion, workItem.version)),
          inArray(job.status, ["pending", "running"]),
          isNotNull(jsonField(job.payload, "capacityWait", "modelProbe")),
        ),
      ),
  );
}

export function* pendingPolicyReadJobsSteps(q: Q) {
  const { job } = q.t;
  return yield* q.all(
    q.orm
      .select({ id: job.id, itemId: jobItemId(q), runAt: job.runAt })
      .from(job)
      .where(
        and(
          eq(job.status, "pending"),
          eq(job.queue, JOB_KIND.start),
          eq(jsonField(job.payload, "policyReadRetry"), "true"),
        ),
      ),
  );
}

export function* cancelPendingItemJobsSteps(q: Q, queue: string, itemId: string, now: number) {
  const { job } = q.t;
  yield* q.exec(
    q.orm
      .update(job)
      .set({ status: "cancelled", finishedAt: now })
      .where(
        and(
          eq(job.queue, queue),
          eq(job.status, "pending"),
          eq(jobItemId(q), itemId),
          isNull(jsonField(job.payload, "policyReadRetry")),
        ),
      ),
  );
}

export function* releaseParkedJobSteps(
  q: Q,
  id: number,
  now: number,
  cancel: boolean,
): Steps<boolean> {
  const { job } = q.t;
  const free = and(
    eq(job.id, id),
    isNull(jsonField(job.payload, "policyReadRetry")),
    or(eq(job.status, "pending"), and(eq(job.status, "running"), lte(job.lockedUntil, now))),
  );
  const lock = yield* q.one(
    q.orm
      .select({
        held: drizzleSql<boolean>`pg_try_advisory_xact_lock(hashtextextended(${"job-claim"}, 0))`,
      })
      .from(drizzleSql`(SELECT 1) AS lock_scope`),
  );
  if (!lock?.held) return false;
  const released = yield* q.all(
    q.orm
      .update(job)
      .set(
        cancel
          ? { status: "cancelled", finishedAt: now, lockedBy: null, lockedUntil: null }
          : {
              status: "pending",
              payload: drizzleSql`${job.payload} - 'capacityWait'`,
              runAt: now,
              lockedBy: null,
              lockedUntil: null,
            },
      )
      .where(free)
      .returning({ id: job.id }),
  );
  return released.length > 0;
}

export function* cancelAdmittedJobSteps(q: Q, id: number, now: number) {
  const { job } = q.t;
  yield* q.exec(
    q.orm
      .update(job)
      .set({ status: "cancelled", finishedAt: now, lockedBy: null, lockedUntil: null })
      .where(
        and(
          eq(job.id, id),
          isNull(jsonField(job.payload, "policyReadRetry")),
          or(eq(job.status, "pending"), and(eq(job.status, "running"), lte(job.lockedUntil, now))),
        ),
      ),
  );
}

export function* runPendingJobNowSteps(q: Q, id: number, now: number) {
  const { job } = q.t;
  yield* q.exec(
    q.orm
      .update(job)
      .set({ runAt: now })
      .where(and(eq(job.id, id), eq(job.status, "pending"), gt(job.runAt, now))),
  );
}

export function* leasedJobsForItemSteps(q: Q, queue: string, itemId: string, now: number) {
  const { job } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: job.id, attempts: job.attempts, worker: job.lockedBy })
      .from(job)
      .where(
        and(
          eq(job.queue, queue),
          eq(job.status, "running"),
          eq(jobItemId(q), itemId),
          isNotNull(job.lockedBy),
          gt(job.lockedUntil, now),
        ),
      ),
  );
  return rows as { id: number; attempts: number; worker: string }[];
}

export function* openMemberVmJobSteps(q: Q, queue: string, memberVmId: string) {
  const { job } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: job.id })
      .from(job)
      .where(
        and(
          eq(job.queue, queue),
          inArray(job.status, ["pending", "running"]),
          eq(jsonField(job.payload, "memberVmId"), memberVmId),
        ),
      )
      .limit(1),
  );
  return row !== undefined;
}

type MemberVmJobCancel = {
  queue: string;
  memberVmId: string;
  statuses: readonly ("pending" | "running")[];
  now: number;
};

export function* cancelMemberVmJobsSteps(q: Q, input: MemberVmJobCancel) {
  const { job } = q.t;
  yield* q.exec(
    q.orm
      .update(job)
      .set({
        status: "cancelled",
        finishedAt: input.now,
        lockedBy: null,
        lockedUntil: null,
        lastError: "member VM deleted",
      })
      .where(
        and(
          eq(job.queue, input.queue),
          inArray(job.status, [...input.statuses]),
          eq(jsonField(job.payload, "memberVmId"), input.memberVmId),
        ),
      ),
  );
}

/** Cancel the item's start and resume jobs other than `exceptJobId`, because its work was accepted. */
export function* cancelAcceptedWorkJobsSteps(
  q: Q,
  itemId: string,
  now: number,
  exceptJobId?: number,
) {
  const { job } = q.t;
  yield* q.exec(
    q.orm
      .update(job)
      .set({
        status: "cancelled",
        lastError: "accepted_work",
        lockedBy: null,
        lockedUntil: null,
        finishedAt: now,
      })
      .where(
        and(
          inArray(job.status, ["pending", "running"]),
          inArray(job.queue, [JOB_KIND.start, JOB_KIND.resume]),
          ne(job.id, exceptJobId ?? -1),
          eq(jobItemId(q), itemId),
        ),
      ),
  );
}

/** The summary on the item's newest merge job. */
export function* latestMergeJobSummarySteps(q: Q, itemId: string) {
  const { job } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ summary: jsonField(job.payload, "summary") })
      .from(job)
      .where(and(eq(job.queue, JOB_KIND.merge), eq(jobItemId(q), itemId)))
      .orderBy(desc(job.id))
      .limit(1),
  );
  return row?.summary ?? null;
}

export function* runningJobIdSteps(q: Q, queue: string, jobKey: string) {
  const { job } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: job.id })
      .from(job)
      .where(and(eq(job.queue, queue), eq(job.jobKey, jobKey), eq(job.status, "running"))),
  );
  return row?.id ?? null;
}

/** Pending and running merge jobs, each with its payload as JSON text. */
export function* openMergeJobsSteps(q: Q) {
  const { job } = q.t;
  return yield* q.all(
    q.orm
      .select({ id: job.id, activationId: job.activationId, payload: jsonText(job.payload) })
      .from(job)
      .where(and(eq(job.queue, JOB_KIND.merge), inArray(job.status, ["pending", "running"]))),
  );
}

export function* ciWaitingJobsSteps(q: Q) {
  const { job } = q.t;
  return yield* q.all(
    q.orm
      .select({
        id: job.id,
        itemId: jsonField(job.payload, "itemId"),
        head: jsonField(job.payload, "ciWake", "head"),
      })
      .from(job)
      .where(and(eq(job.status, "running"), isNotNull(jsonField(job.payload, "ciWake", "head")))),
  );
}

export function* armCiWakeSteps(q: Q, jobId: number, head: string | null) {
  const { job } = q.t;
  const payload =
    head === null
      ? drizzleSql`${job.payload} - 'ciWake'`
      : drizzleSql`jsonb_set(${job.payload}, '{ciWake}', jsonb_build_object('head', ${head}::text))`;
  yield* q.exec(q.orm.update(job).set({ payload }).where(eq(job.id, jobId)));
}

export function* wakeCiWaitSteps(q: Q, jobId: number, now: number) {
  const { job } = q.t;
  yield* q.exec(
    q.orm
      .update(job)
      .set({
        payload: drizzleSql`jsonb_set(${job.payload}, '{ciWake,wokeAt}', to_jsonb(${now}::bigint))`,
      })
      .where(and(eq(job.id, jobId), isNotNull(jsonField(job.payload, "ciWake", "head")))),
  );
}

export function* pruneFinishedJobsSteps(q: Q, cutoff: number, limit: number): Steps<number> {
  const { job, schedulerAdmission: admission, closeoutRetryWindow: retry } = q.t;
  const prunable = q.orm
    .select({ id: job.id })
    .from(job)
    .where(
      and(
        inArray(job.status, ["done", "cancelled"]),
        isNull(job.recurringEveryMs),
        lt(job.finishedAt, cutoff),
        notExists(
          q.orm
            .select({ one: drizzleSql`1` })
            .from(admission)
            .where(eq(admission.jobId, job.id)),
        ),
        notExists(
          q.orm
            .select({ one: drizzleSql`1` })
            .from(retry)
            .where(eq(retry.jobId, job.id)),
        ),
      ),
    )
    .limit(limit);
  const deleted = yield* q.all(
    q.orm.delete(job).where(inArray(job.id, prunable)).returning({ id: job.id }),
  );
  return deleted.length;
}
