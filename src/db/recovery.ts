import { journalCaught } from "../journal";
import { journal } from "./journal";
import {
  heartbeatInstanceSteps,
  ownerGoneSteps,
  roleRunsJobs,
  type InstanceRole,
} from "./instances";
import { finishOrphanedCommandDeliveriesSteps } from "./command-delivery";
import { and, desc, eq, inArray, isNotNull, isNull, like, or, sql, type SQL } from "drizzle-orm";
import {
  decideStartup,
  hasVerificationCandidate,
  JOB_KIND,
  MAX_TRANSIENT_RETRIES,
  OUTBOX_ACTIVITY,
  transientRetryDelayMs,
  type StartupDecision,
  type WorkItemState,
} from "../core";
import { applyDecisionSteps } from "./decisions";
import { emitJobReady, enqueueJobOnceSteps } from "./jobs";
import { enqueueOutboxOnceSteps } from "./outbox";
import {
  applyWorkItemEventSteps,
  forgetRecoveryAttemptSteps,
  getWorkItemSteps,
  listInFlightItemsSteps,
  listWorkItemsByStatesSteps,
  saveCheckpointSteps,
} from "./items";
import type { WorkItemRecord } from "./items";
import {
  runnerHoldsRunWorkSteps,
  runnerLeaseCutoff,
  shiftRunnerLeasesForDowntimeSteps,
} from "./runner-lease";
import { mergeCallInFlightSteps } from "./remote-merges";
import {
  lostRunnerWorkCommandSteps,
  runnerWorkGenerationSteps,
  scheduleLostPublicationSteps,
} from "./runner-backend-reads";
import { ensureRestartQuestionSteps } from "./restart-hold";
import { closeRunnerTurnWaitSteps, publicationRecoveringSql } from "./runner-turn-waits";
import { runnerWorkAssignmentSteps } from "./runner-work";
import {
  claimRunFromSteps,
  getRunSteps,
  markRunSteps,
  releaseRunCapacitySteps,
  runOwnerSteps,
} from "./runs";
import { pendingRestartHandoffSteps, restartSteps } from "./restart";
import { dropSchedulerAdmissionSteps } from "./scheduling";
import { jsonField } from "./json-text";
import type { Db, Q, Steps } from "./db";

/** Commit dirty files on the item branch. Shutdown awaits it before the database closes. */
export type ShutdownWipCommit = (item: WorkItemRecord) => void | Promise<void>;

const STARTUP_STATES = [
  "awaiting_input",
  "running",
  "verifying",
  "recovering",
  "merge_queue",
] as const satisfies readonly WorkItemState[];

const STARTUP_RESUME_SPACING_MS = 5_000;

export const RUN_TAKEOVER_JOB = "run.takeover";
export const RUN_TAKEOVER_MS = 30_000;

export type RecoveryOptions = {
  role?: InstanceRole;
  offlineBudgetMs?: number;
  beforeClaim?: () => Promise<void>;
  /** Takes over only this run, and only while `guard` holds in the claiming transaction. */
  only?: { runId: string; guard: (q: Q) => Steps<boolean> };
};

/**
 * On process start, resume a live run once or ask whether to start it again. An item in the merge
 * queue keeps its place; one whose merge call may have been in flight asks GitHub before it moves.
 * Downtime of the instance that owned a run, up to `offlineBudgetMs`, does not count against its
 * open runner lease while no other instance was alive.
 */
export function* recoverOnStartupSteps(
  q: Q,
  now: number,
  offlineBudgetMs: number | undefined,
  instanceId: string | undefined,
  wake: { armed: boolean },
) {
  yield* shiftRunnerLeasesForDowntimeSteps(q, now, offlineBudgetMs, instanceId);
  return yield* recoverItemsSteps(q, now, instanceId, true, wake);
}

export async function recoverOnStartup(
  store: Db,
  now = Date.now(),
  offlineBudgetMs?: number,
  instanceId?: string,
  options: Omit<RecoveryOptions, "offlineBudgetMs"> = {},
): Promise<StartupDecision[]> {
  return recoverItems(store, now, instanceId, true, { ...options, offlineBudgetMs });
}

export async function takeOverGoneRuns(
  store: Db,
  instanceId: string,
  now = Date.now(),
  options: Omit<RecoveryOptions, "offlineBudgetMs"> = {},
): Promise<StartupDecision[]> {
  return recoverItems(store, now, instanceId, false, options);
}

async function recoverItems(
  store: Db,
  now: number,
  instanceId: string | undefined,
  unowned: boolean,
  options: RecoveryOptions,
): Promise<StartupDecision[]> {
  if (!roleRunsJobs(options.role ?? "all")) return [];
  const wake = { armed: false };
  await store.transaction((q) =>
    shiftRunnerLeasesForDowntimeSteps(q, now, options.offlineBudgetMs, instanceId),
  );
  const { only } = options;
  const candidates = (
    await store.transaction((q) => recoveryCandidatesSteps(q, now, instanceId, unowned))
  ).filter((candidate) => only === undefined || candidate.item.currentRunId === only.runId);
  await options.beforeClaim?.();
  const pass = recoveryPass(now);
  const decisions: StartupDecision[] = [];
  const taken: RecoveryCandidate[] = [];
  for (const candidate of candidates) {
    const recovered = await store.transaction(function* (q) {
      if (only && !(yield* only.guard(q))) return null;
      return yield* recoverCandidateSteps(q, candidate, instanceId, unowned, pass, wake);
    });
    if (recovered === null) continue;
    taken.push(candidate);
    if (recovered.decision) decisions.push(recovered.decision);
  }
  await store.transaction((q) => finishRecoverySteps(q, taken, now, wake));
  if (wake.armed) emitJobReady(store);
  return decisions;
}

type RecoveryCandidate = { item: WorkItemRecord; owner: string | null };

function recoveryPass(now: number) {
  let resumes = 0;
  return { now, nextResumeAt: () => now + STARTUP_RESUME_SPACING_MS * resumes++ };
}

function* recoveryCandidatesSteps(
  q: Q,
  now: number,
  instanceId: string | undefined,
  unowned: boolean,
): Steps<RecoveryCandidate[]> {
  const gone = instanceId === undefined ? null : yield* ownerGoneSteps(q, instanceId, now);
  if (instanceId !== undefined) yield* finishOrphanedCommandDeliveriesSteps(q, now);
  const candidates: RecoveryCandidate[] = [];
  for (const item of yield* listWorkItemsByStatesSteps(q, STARTUP_STATES)) {
    const owner = item.currentRunId === null ? null : yield* runOwnerSteps(q, item.currentRunId);
    if (gone === null || (owner === null ? unowned : gone(owner))) candidates.push({ item, owner });
  }
  return candidates;
}

function* claimCandidateSteps(
  q: Q,
  candidate: RecoveryCandidate,
  instanceId: string,
  unowned: boolean,
  now: number,
): Steps<WorkItemRecord | null> {
  const item = yield* getWorkItemSteps(q, candidate.item.id, true);
  if (!item || item.currentRunId !== candidate.item.currentRunId) return null;
  if (!(STARTUP_STATES as readonly WorkItemState[]).includes(item.state)) return null;
  if (item.currentRunId === null) return item.version === candidate.item.version ? item : null;
  const owner = yield* runOwnerSteps(q, item.currentRunId);
  if (owner !== candidate.owner) return null;
  if (owner === null ? !unowned : !(yield* ownerGoneSteps(q, instanceId, now))(owner)) return null;
  if (!(yield* claimRunFromSteps(q, item.currentRunId, owner, instanceId))) return null;
  if (owner !== null)
    journal(`run ${item.currentRunId} taken over item=${item.id} from=${owner} by=${instanceId}`);
  return item;
}

function* recoverCandidateSteps(
  q: Q,
  candidate: RecoveryCandidate,
  instanceId: string | undefined,
  unowned: boolean,
  pass: ReturnType<typeof recoveryPass>,
  wake: { armed: boolean },
): Steps<{ decision: StartupDecision | null } | null> {
  const item =
    instanceId === undefined
      ? candidate.item
      : yield* claimCandidateSteps(q, candidate, instanceId, unowned, pass.now);
  if (item === null) return null;
  return { decision: yield* decideRecoverySteps(q, item, pass, wake) };
}

function* recoverItemsSteps(
  q: Q,
  now: number,
  instanceId: string | undefined,
  unowned: boolean,
  wake: { armed: boolean },
): Steps<StartupDecision[]> {
  const pass = recoveryPass(now);
  const decisions: StartupDecision[] = [];
  const taken: RecoveryCandidate[] = [];
  for (const candidate of yield* recoveryCandidatesSteps(q, now, instanceId, unowned)) {
    const recovered = yield* recoverCandidateSteps(q, candidate, instanceId, unowned, pass, wake);
    if (recovered === null) continue;
    taken.push(candidate);
    if (recovered.decision) decisions.push(recovered.decision);
  }
  yield* finishRecoverySteps(q, taken, now, wake);
  return decisions;
}

function* decideRecoverySteps(
  q: Q,
  item: WorkItemRecord,
  pass: ReturnType<typeof recoveryPass>,
  wake: { armed: boolean },
): Steps<StartupDecision | null> {
  const { now } = pass;
  const restart = yield* ensureRestartQuestionSteps(q, item, now);
  if (restart.armed) wake.armed = true;
  if (restart.held) return { type: "ask_restart" };
  if (yield* hasParkedCapacityWaitSteps(q, item)) return null;
  if (yield* hasPendingAnswerResumeSteps(q, item.id)) return null;
  if (yield* hasPendingTransientRetrySteps(q, item)) return null;
  const holds = yield* runnerHoldsWorkSteps(q, item, now);
  const decision = decideStartup({
    itemState: item.state,
    recoveryAttempts: item.recoveryAttempts,
    checkpoint: item.checkpoint,
    runnerHoldsWork: holds,
    mergeCallInFlight: yield* mergeCallInFlightSteps(q, item.id),
    runActive: yield* runActiveSteps(q, item),
    ...(item.resumedAt === null ? {} : { sinceResumeMs: now - item.resumedAt }),
  });
  // A re-verify the shutdown cut short attaches to the runner's Closeout work itself.
  const followed =
    decision.type === "resume"
      ? decision.reattach === true && (yield* hasPendingResumeSteps(q, item.id, "process_restart"))
      : decision.type === "reverify" &&
        holds &&
        item.state === "verifying" &&
        (yield* hasOpenReverifySteps(q, item.id));
  if (
    !followed &&
    (yield* applyDecisionSteps(q, item, decision, now, {
      ...(decision.type === "resume" ? { runAt: pass.nextResumeAt() } : {}),
    }))
  )
    wake.armed = true;
  return decision;
}

function* finishRecoverySteps(
  q: Q,
  taken: readonly RecoveryCandidate[],
  now: number,
  wake: { armed: boolean },
): Steps<void> {
  const takenIds = new Set(taken.map(({ item }) => item.id));
  for (const item of yield* listWorkItemsByStatesSteps(q, ["awaiting_input"])) {
    if (takenIds.has(item.id) && item.currentRunId !== null)
      yield* releaseRunCapacitySteps(q, item.currentRunId, now);
  }
  if (!taken.some(({ item }) => item.state === "awaiting_input")) return;
  const { inserted } = yield* enqueueJobOnceSteps(q, {
    queue: JOB_KIND.catchup,
    jobKey: `startup-questions:${now}`,
    payload: { reason: "open_questions" },
    now,
  });
  if (inserted) wake.armed = true;
}

/** A capacity wait already has its next attempt; restarting neither spends recovery nor adds a job. */
function* hasParkedCapacityWaitSteps(q: Q, item: WorkItemRecord) {
  if (item.cancelRequested || !["running", "recovering", "verifying"].includes(item.state))
    return false;
  const { job } = q.t;
  return yield* jobExistsSteps(
    q,
    eq(job.status, "pending"),
    inArray(job.queue, [JOB_KIND.start, JOB_KIND.resume, JOB_KIND.reverify]),
    payloadIs(q, "itemId", item.id),
    isNotNull(jsonField(job.payload, "capacityWait")),
    or(isNull(job.itemVersion), eq(job.itemVersion, item.version)),
  );
}

function* jobExistsSteps(q: Q, ...conditions: (SQL | undefined)[]) {
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(q.t.job)
      .where(and(...conditions)),
  );
  return row !== undefined;
}

function payloadIs(q: Q, key: "itemId" | "reason", value: string): SQL {
  return sql`${jsonField(q.t.job.payload, key)} = ${value}`;
}

function* hasOpenReverifySteps(q: Q, itemId: string) {
  const { job } = q.t;
  return yield* jobExistsSteps(
    q,
    eq(job.queue, JOB_KIND.reverify),
    inArray(job.status, ["pending", "running"]),
    payloadIs(q, "itemId", itemId),
  );
}

function* hasPendingTransientRetrySteps(q: Q, item: WorkItemRecord) {
  const { job } = q.t;
  return yield* jobExistsSteps(
    q,
    inArray(job.queue, [JOB_KIND.resume, JOB_KIND.reverify]),
    eq(job.status, "pending"),
    payloadIs(q, "itemId", item.id),
    payloadIs(q, "reason", "transient_failure"),
    or(isNull(job.itemVersion), eq(job.itemVersion, item.version)),
  );
}

function keepsVerification(item: WorkItemRecord): boolean {
  return item.state === "verifying" && hasVerificationCandidate(item.checkpoint);
}

function* hasPendingResumeSteps(q: Q, itemId: string, reason: string) {
  const { job } = q.t;
  return yield* jobExistsSteps(
    q,
    eq(job.queue, JOB_KIND.resume),
    eq(job.status, "pending"),
    payloadIs(q, "itemId", itemId),
    payloadIs(q, "reason", reason),
  );
}

function* ownsSteps(q: Q, item: WorkItemRecord, instanceId: string | undefined) {
  if (instanceId === undefined || item.currentRunId === null) return true;
  const owner = yield* runOwnerSteps(q, item.currentRunId);
  return owner === null || owner === instanceId;
}

export function* prepareShutdownSteps(q: Q, now: number, instanceId: string | undefined) {
  if (instanceId !== undefined) yield* heartbeatInstanceSteps(q, instanceId, now);
  for (const item of yield* listWorkItemsByStatesSteps(q, ["running", "verifying"])) {
    if (!(yield* ownsSteps(q, item, instanceId))) continue;
    if ((yield* hasParkedCapacityWaitSteps(q, item)) || (yield* runnerHoldsWorkSteps(q, item, now)))
      continue;
    if (item.currentRunId !== null) {
      yield* markRunSteps(q, item.currentRunId, "lost", now);
      if (instanceId === undefined || (yield* runOwnerSteps(q, item.currentRunId)) === instanceId)
        yield* forgetRecoveryAttemptSteps(q, item.id);
    }
    if (!keepsVerification(item)) yield* applyWorkItemEventSteps(q, item.id, "lease_expired");
  }
  for (const item of yield* listWorkItemsByStatesSteps(q, ["merge_queue"])) {
    if (!(yield* ownsSteps(q, item, instanceId))) continue;
    if (!(yield* runActiveSteps(q, item))) continue;
    yield* markRunSteps(q, item.currentRunId!, "lost", now);
    yield* applyWorkItemEventSteps(q, item.id, "lease_expired");
  }
}

/**
 * SIGINT / SIGTERM. Commit WIP on each in-flight item branch, then move running
 * work to recovering. A run this instance owns and cuts short gives back its resume
 * attempt, so the next start resumes it without asking. Work a runner still
 * holds keeps its state: an agent turn, or a verifying item's Closeout review or
 * check run. An item waiting in
 * the merge queue keeps its state and its place for the next start to pick up; one
 * whose run is still active is left for a re-verify.
 */
export async function prepareShutdown(
  store: Db,
  now = Date.now(),
  commitWip?: ShutdownWipCommit,
  instanceId?: string,
): Promise<void> {
  if (commitWip !== undefined) {
    for (const item of await store.run(listInFlightItemsSteps)) {
      if (!(await store.run((q) => ownsSteps(q, item, instanceId)))) continue;
      try {
        await commitWip(item);
      } catch (caughtError1) {
        journalCaught(caughtError1, "recovery.prepareShutdown.commitWip", item.id);
        // The lease move still happens. A missing worktree is not a reason to skip shutdown.
      }
    }
  }
  await store.transaction((q) => prepareShutdownSteps(q, now, instanceId));
}

function* runActiveSteps(q: Q, item: WorkItemRecord) {
  return (
    item.currentRunId !== null && (yield* getRunSteps(q, item.currentRunId))?.status === "active"
  );
}

function* runnerHoldsWorkSteps(q: Q, item: WorkItemRecord, now: number) {
  return (
    (item.state === "running" || item.state === "verifying") &&
    item.currentRunId !== null &&
    ((yield* runnerHoldsRunWorkSteps(q, item.currentRunId, now, item.cancelRequested)) ||
      (yield* publicationHoldsWorkSteps(q, item, item.currentRunId, now)))
  );
}

function* publicationHoldsWorkSteps(q: Q, item: WorkItemRecord, runId: string, now: number) {
  if (item.cancelRequested || item.state !== "running") return false;
  if ((yield* lostRunnerWorkCommandSteps(q, runId)) !== undefined) return true;
  const generation = yield* runnerWorkGenerationSteps(q, runId);
  return generation !== null && (yield* scheduleLostPublicationSteps(q, runId, generation, now));
}

const ORPHAN_GRACE_MS = 5 * 60_000;

/** Whether a running job, or a pending one for the item's version, moves work item `i`. */
function progressJobSql(q: Q, running: SQL = sql`j.status = 'running'`): SQL {
  return sql`EXISTS (SELECT 1 FROM job j WHERE ${jobPayloadText(q, "j", "itemId")} = i.id
    AND (${running} OR (j.status = 'pending' AND (j.item_version IS NULL
      OR j.item_version = i.version OR j.queue IN (${JOB_KIND.command}, ${JOB_KIND.reverify})))))`;
}

function reclaimableRunningJobSql(now: number): SQL {
  return sql`(j.status = 'running' AND (j.locked_until IS NULL
  OR j.locked_until > ${now} OR j.item_version IS NULL OR j.item_version = i.version))`;
}

function jobPayloadText(q: Q, alias: "job" | "j", key: "itemId" | "retry"): SQL {
  const payload = sql.raw(`${alias}.payload`);
  return sql`(${payload}->>${sql.raw(`'${key}'`)})`;
}

function* jobOwnsProgressSteps(q: Q, itemId: string, now: number): Steps<boolean> {
  const rows = yield* q.all(
    q.orm
      .select({ one: sql`1` })
      .from(sql`work_item i`)
      .where(sql`i.id = ${itemId} AND ${progressJobSql(q, reclaimableRunningJobSql(now))}`),
  );
  return rows.length > 0;
}

function* hasPendingAnswerResumeSteps(q: Q, itemId: string): Steps<boolean> {
  const { job: jobs } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(jobs)
      .where(
        and(
          inArray(jobs.status, ["pending", "running"]),
          like(jobs.jobKey, "resume:answer:%"),
          sql`${jobPayloadText(q, "job", "itemId")} = ${itemId}`,
        ),
      ),
  );
  return row !== undefined;
}

/** Item or run ids a recovery pass changed, and whether it armed a job to wake the loop for. */
type RecoveryResult = { ids: string[]; armed: boolean };

/**
 * Queue work again for an in-flight item nothing is moving: no pending or running job, no live
 * runner work, and no job finished within the grace period. A merge in progress fails closed into
 * a re-verify, as on startup, so Closeout checks the head before the merge job is queued again.
 */
export function* requeueOrphanedWorkSteps(q: Q, now: number): Steps<RecoveryResult> {
  const orphans = yield* q.all(
    q.orm
      .select({
        id: sql<string>`i.id`,
        finished: sql<number>`(SELECT MAX(j.finished_at) FROM job j
          WHERE ${jobPayloadText(q, "j", "itemId")} = i.id)`.mapWith(Number),
      })
      .from(sql`work_item i`)
      .where(
        sql`i.state IN ('running','verifying','recovering','merge_queue') AND i.cancel_requested = 0
       AND NOT ${progressJobSql(q)}
       AND NOT EXISTS (SELECT 1 FROM runner_work w WHERE w.run_id = i.current_run_id
         AND w.ended_at IS NULL AND w.lease_until > ${runnerLeaseCutoff(now)})
       AND NOT EXISTS (SELECT 1 FROM runner_work WHERE runner_work.run_id = i.current_run_id
         AND ${publicationRecoveringSql(q)})
       AND (SELECT MAX(j.finished_at) FROM job j WHERE ${jobPayloadText(q, "j", "itemId")} = i.id)
         < ${now - ORPHAN_GRACE_MS}`,
      ),
  );
  const requeued: string[] = [];
  let armed = false;
  for (const { id, finished } of orphans) {
    const found = yield* getWorkItemSteps(q, id);
    if (!found) continue;
    const runless = yield* runlessSinceSteps(q, found, finished);
    if (runless !== null && runless > now - RUNLESS_BREACH_MS) continue;
    if (runless !== null && (yield* runlessRestartedSteps(q, found.id, now))) {
      journal(`item ${found.linearIdentifier} is running without an active run again; asking`);
      armed = (yield* applyDecisionSteps(q, found, { type: "ask_restart" }, now)) || armed;
      continue;
    }
    if (runless !== null)
      journal(
        `item ${found.linearIdentifier} is running without an active run or a pending start for 10 minutes; starting a fresh run`,
      );
    const hold = yield* q.transaction((tx) => ensureRestartQuestionSteps(tx, found, now));
    armed ||= hold.armed;
    if (hold.held) continue;
    if (found.state === "merge_queue")
      yield* q.transaction((tx) => applyWorkItemEventSteps(tx, found.id, "lease_expired"));
    const item = (yield* getWorkItemSteps(q, id)) ?? found;
    const key = `${runless === null ? "orphan" : "runless"}:${item.id}:${now}`;
    const { inserted } = yield* enqueueJobOnceSteps(q, {
      queue: item.state === "verifying" ? JOB_KIND.reverify : JOB_KIND.resume,
      jobKey: key,
      payload:
        item.state === "verifying"
          ? { itemId: item.id, runId: item.currentRunId, recheckHead: true, failClosed: true }
          : {
              itemId: item.id,
              runId: item.currentRunId,
              freshSession: true,
              checkpoint: item.checkpoint,
              reason: "orphaned",
              ...(runless === null ? {} : { freshRun: true }),
              ...(yield* pendingRestartHandoffSteps(q, item.id)),
            },
      now,
    });
    armed ||= inserted;
    if (item.sessionKey !== null)
      yield* q.transaction((tx) =>
        enqueueOutboxOnceSteps(tx, {
          target: OUTBOX_ACTIVITY.target,
          op: OUTBOX_ACTIVITY.op,
          orderingKey: item.sessionKey!,
          idempotencyKey: key,
          payload: {
            sessionId: item.sessionKey,
            kind: "thought",
            body: `Nothing was moving ${item.linearIdentifier} forward, so Paws picked it up again.`,
          },
          now,
        }),
      );
    requeued.push(item.id);
  }
  return { ids: requeued, armed };
}

const UNPLACED_RUN_MS = 2 * 60_000;

export function* requeueUnplacedRunsSteps(q: Q, now: number): Steps<RecoveryResult> {
  const rows = yield* q.all(
    q.orm
      .select({ id: sql<string>`i.id` })
      .from(sql`work_item i`)
      .where(
        sql`i.state = 'running' AND i.cancel_requested = 0
       AND (SELECT MAX(e.at) FROM work_item_event e WHERE e.item_id = i.id) < ${now - UNPLACED_RUN_MS}
       AND NOT EXISTS (SELECT 1 FROM runner_work w WHERE w.run_id = i.current_run_id)
       AND NOT EXISTS (SELECT 1 FROM runner_command c WHERE c.run_id = i.current_run_id)
       AND NOT EXISTS (SELECT 1 FROM job j WHERE ${jobPayloadText(q, "j", "itemId")} = i.id
         AND j.status = 'running' AND (j.locked_until IS NULL OR j.locked_until > ${now}))
       AND EXISTS (SELECT 1 FROM job j WHERE ${jobPayloadText(q, "j", "itemId")} = i.id
         AND j.status = 'pending' AND j.queue IN (${JOB_KIND.start}, ${JOB_KIND.resume}))`,
      ),
  );
  const ids: string[] = [];
  let armed = false;
  for (const { id } of rows) {
    const found = yield* getWorkItemSteps(q, id);
    if (!found) continue;
    const pending = yield* pendingRestartHandoffSteps(q, id);
    yield* applyWorkItemEventSteps(q, id, "lease_expired", { now });
    const item = yield* getWorkItemSteps(q, id);
    const restarted = yield* restartSteps(q, item!, {
      reason: "follow_up",
      body: pending.handoff ?? UNPLACED_HANDOFF,
      now,
      ...(pending.limit === undefined ? {} : { limit: pending.limit }),
    });
    if (!restarted) continue;
    journal(`item ${found.linearIdentifier} was running without a runner; queued it again`);
    armed ||= restarted.armed;
    ids.push(id);
  }
  return { ids, armed };
}

const UNPLACED_HANDOFF = "Start the task once a runner is available.";

export function* releaseStrandedQueuedRunsSteps(
  q: Q,
  now: number,
  interrupted?: { itemId: string; jobId: number },
): Steps<void> {
  const cutoff = interrupted ? now + 1 : now - UNPLACED_RUN_MS;
  const rows = yield* q.all(
    q.orm
      .select({
        itemId: sql<string>`i.id`,
        identifier: sql<string>`i.linear_identifier`,
        runId: sql<string>`r.id`,
      })
      .from(sql`work_item i JOIN run r ON r.id = i.current_run_id`)
      .where(
        sql`i.state = 'queued' AND i.cancel_requested = 0${interrupted ? sql` AND i.id = ${interrupted.itemId}` : sql``}
         AND r.status IN ('active', 'provisioning') AND r.created_at < ${cutoff}
         AND NOT EXISTS (SELECT 1 FROM work_item_event e WHERE e.item_id = i.id AND e.at >= ${cutoff})
         AND NOT EXISTS (SELECT 1 FROM runner_work w WHERE w.run_id = r.id)
         AND NOT EXISTS (SELECT 1 FROM runner_command c WHERE c.run_id = r.id)
         AND NOT EXISTS (SELECT 1 FROM job j WHERE ${jobPayloadText(q, "j", "itemId")} = i.id
           AND j.id <> ${interrupted?.jobId ?? -1}
           AND ((j.status = 'running' AND (j.locked_until IS NULL OR j.locked_until > ${now})
             AND j.queue IN (${JOB_KIND.start}, ${JOB_KIND.resume}, ${JOB_KIND.reverify}))
           OR (j.status = 'pending' AND j.queue = ${JOB_KIND.reverify})))`,
      ),
  );
  for (const { itemId, identifier, runId } of rows) {
    yield* markRunSteps(q, runId, "lost", now);
    if (!interrupted) yield* dropSchedulerAdmissionSteps(q, itemId);
    journal(`item ${identifier} was queued with an active run and no work; released it`);
  }
}

const RUNLESS_BREACH_MS = 10 * 60_000;
const RUNLESS_RESTART_WINDOW_MS = 60 * 60_000;

function* runlessSinceSteps(q: Q, item: WorkItemRecord, finished: number): Steps<number | null> {
  if (item.state !== "running" || (yield* runActiveSteps(q, item))) return null;
  const run = item.currentRunId === null ? null : yield* getRunSteps(q, item.currentRunId);
  return Math.max(run?.updatedAt ?? 0, finished);
}

function* runlessRestartedSteps(q: Q, itemId: string, now: number): Steps<boolean> {
  const { job } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: job.id })
      .from(job)
      .where(
        and(
          like(job.jobKey, `runless:${itemId}:%`),
          sql`${job.createdAt} > ${now - RUNLESS_RESTART_WINDOW_MS}`,
        ),
      )
      .limit(1),
  );
  return row !== undefined;
}

export async function requeueOrphanedWork(store: Db, now: number): Promise<string[]> {
  const result = await store.run((q) => requeueOrphanedWorkSteps(q, now));
  if (result.armed) emitJobReady(store);
  return result.ids;
}

/**
 * Close abandoned runner work once per scheduler dispatch. Live job owners handle their own
 * runner failures; delivered results remain available for import. The item follows its existing
 * lease-expiry transition atomically with the run and slot cleanup.
 */
export function* closeExpiredRunnerLeasesSteps(q: Q, now: number): Steps<RecoveryResult> {
  const cutoff = runnerLeaseCutoff(now);
  const rows = yield* q.all(
    q.orm
      .select({
        runId: sql<string>`w.run_id`,
        generation: sql<number>`w.generation`.mapWith(Number),
      })
      .from(sql`runner_work w JOIN run r ON r.id = w.run_id`)
      .where(
        sql`w.ended_at IS NULL AND w.lease_until <= ${cutoff}
           AND NOT EXISTS (SELECT 1 FROM job j WHERE ${jobPayloadText(q, "j", "itemId")}=r.item_id
             AND j.status='running' AND (j.locked_until IS NULL OR j.locked_until> ${now}))
           AND r.status IN ('active', 'provisioning')
           AND NOT EXISTS (SELECT 1 FROM runner_result result
             WHERE result.run_id=w.run_id AND result.generation=w.generation
               AND result.command_id=w.command_id)`,
      ),
  );
  let armed = false;
  for (const row of rows) {
    if (yield* scheduleLostPublicationSteps(q, row.runId, row.generation, now)) {
      armed = true;
      continue;
    }
    armed = (yield* expireRunnerWorkSteps(q, row, now)) || armed;
  }
  return { ids: rows.map((row) => row.runId), armed };
}

function* expireRunnerWorkSteps(
  q: Q,
  row: { runId: string; generation: number },
  now: number,
): Steps<boolean> {
  const { runnerWork, runnerWorkGrant } = q.t;
  const run = (yield* getRunSteps(q, row.runId))!;
  const item = yield* getWorkItemSteps(q, run.itemId);
  const current =
    item?.currentRunId === row.runId &&
    ["running", "verifying", "merge_queue"].includes(item.state);
  if (current && !keepsVerification(item))
    yield* applyWorkItemEventSteps(q, item.id, "lease_expired");
  yield* markRunSteps(q, row.runId, "lost", now);
  yield* q.exec(
    q.orm
      .update(runnerWork)
      .set({ endedAt: now })
      .where(and(eq(runnerWork.runId, row.runId), isNull(runnerWork.endedAt))),
  );
  yield* q.exec(q.orm.delete(runnerWorkGrant).where(eq(runnerWorkGrant.runId, row.runId)));
  return current ? yield* followExpiredLeaseSteps(q, item, row.generation, now) : false;
}

export function* expireUnpublishedLostWorkSteps(
  q: Q,
  runId: string,
  generation: number,
  now: number,
): Steps<boolean> {
  const run = yield* getRunSteps(q, runId);
  const work = yield* runnerWorkAssignmentSteps(q, runId);
  if (
    !run ||
    !["active", "provisioning"].includes(run.status) ||
    work?.generation !== generation ||
    work.endedAt === null ||
    (yield* jobOwnsProgressSteps(q, run.itemId, now))
  )
    return false;
  yield* closeRunnerTurnWaitSteps(q, runId, generation, "cancelled", "Runner work was lost", now);
  return yield* expireRunnerWorkSteps(q, { runId, generation }, now);
}

export async function closeExpiredRunnerLeases(store: Db, now: number): Promise<string[]> {
  const result = await store.transaction((q) => closeExpiredRunnerLeasesSteps(q, now));
  if (result.armed) emitJobReady(store);
  return result.ids;
}

/** Whether the follow-up armed a job. */
function* followExpiredLeaseSteps(
  q: Q,
  before: WorkItemRecord,
  generation: number,
  now: number,
): Steps<boolean> {
  const item = yield* getWorkItemSteps(q, before.id);
  if (!item || item.cancelRequested || item.currentRunId !== before.currentRunId) return false;
  const hold = yield* ensureRestartQuestionSteps(q, item, now);
  if (hold.held) return hold.armed;
  if (
    (yield* jobOwnsProgressSteps(q, item.id, now)) ||
    (yield* hasPendingAnswerResumeSteps(q, item.id))
  )
    return false;
  const verify = before.state === "merge_queue" || keepsVerification(before);
  if (verify !== (item.state === "verifying")) return false;
  const retry = (yield* lastAdvancingRetrySteps(q, item.id)) + 1;
  if (retry > MAX_TRANSIENT_RETRIES)
    return yield* applyDecisionSteps(q, item, { type: "ask_restart" }, now);
  if (item.checkpoint?.phase === "merge_queue")
    yield* saveCheckpointSteps(q, item.id, { ...item.checkpoint, phase: "verifying" });
  const runAt = now + transientRetryDelayMs(retry, null);
  const jobKey = `lease-expired:${item.id}:${before.currentRunId}:${generation}`;
  const { inserted } = verify
    ? yield* enqueueJobOnceSteps(q, {
        queue: JOB_KIND.reverify,
        jobKey,
        runAt,
        maxAttempts: Math.max(1, MAX_TRANSIENT_RETRIES - retry + 1),
        payload: {
          itemId: item.id,
          runId: item.currentRunId,
          reason: "transient_failure",
          retry,
          recheckHead: true,
          failClosed: true,
        },
        now,
      })
    : yield* enqueueJobOnceSteps(q, {
        queue: JOB_KIND.resume,
        jobKey,
        runAt,
        payload: {
          itemId: item.id,
          runId: item.currentRunId,
          reason: "transient_failure",
          retry,
          ...(yield* pendingRestartHandoffSteps(q, item.id)),
        },
        now,
      });
  return inserted;
}

function* lastAdvancingRetrySteps(q: Q, itemId: string): Steps<number> {
  const { job: jobs } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ retry: jobPayloadText(q, "job", "retry") })
      .from(jobs)
      .where(
        and(
          inArray(jobs.queue, [JOB_KIND.start, JOB_KIND.resume, JOB_KIND.reverify]),
          sql`${jobPayloadText(q, "job", "itemId")} = ${itemId}`,
        ),
      )
      .orderBy(desc(jobs.id))
      .limit(1),
  );
  const retry = Number(row?.retry);
  return Number.isFinite(retry) ? retry : 0;
}
