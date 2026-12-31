import { listWaitsSteps, waitingForRetry } from "./wait-record";
import { currentJobVersion } from "./liveness";
import { journalCaught, journalReason } from "../journal";
import { journal } from "./journal";
import {
  heartbeatInstanceSteps,
  ownerGoneSteps,
  roleRunsJobs,
  type InstanceRole,
} from "./instances";
import { finishOrphanedCommandDeliveriesSteps } from "./command-delivery";
import {
  and,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  like,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import {
  CLOSEOUT_WAITS,
  type CloseoutWaitReason,
  decideStartup,
  isTransientDatabaseError,
  hasVerificationCandidate,
  JOB_KIND,
  MAX_TRANSIENT_RETRIES,
  transientRetryDelayMs,
  type StartupDecision,
  type WorkItemState,
} from "../core";
import { stopRunningCloseoutSteps } from "./closeout-progress";
import { applyDecisionSteps } from "./decisions";
import { cancelLostStartSteps, claimWhere, emitJobReady, enqueueJobOnceSteps } from "./jobs";
import { itemStateSinceSql } from "./item-state-since";
import { itemHasOpenQuestionSteps } from "./question-handoffs";
import { queueMergeSteps } from "./queue-merge";
import { recordSessionActivitySteps } from "./session-activity";
import {
  applyWorkItemEventSteps,
  forgetRecoveryAttemptSteps,
  getWorkItemSteps,
  itemKeySteps,
  listInFlightItemsSteps,
  listWorkItemsByStatesSteps,
  markResumedSteps,
  saveCheckpointSteps,
} from "./items";
import type { WorkItemRecord } from "./items";
import {
  runnerHoldsRunWorkSteps,
  runnerLeaseCutoff,
  shiftRunnerLeasesForDowntimeSteps,
} from "./runner-lease";
import { answerExecutionSteps, lockExecutionSteps } from "./executions";
import { runExecutionSteps } from "./runner-executions";
import { endTurnSteps, itemTurnOpen, itemWorkRunSteps, lockOpenTurnSteps } from "./turn-executions";
import { mergeCallInFlightSteps } from "./delivery-executions";
import { publicationHoldsRunSteps } from "./runner-backend-reads";
import { PUBLISH_BUNDLE_JOB } from "./run-bundles";
import { ensureRestartQuestionSteps } from "./restart-hold";
import {
  claimRunFromSteps,
  getRunSteps,
  markRunSteps,
  releaseRunCapacitySteps,
  runOwnerSteps,
} from "./runs";
import { pendingRestartHandoffSteps, restartSteps } from "./restart";
import { dropSchedulerAdmissionSteps, lockSchedulerAdmissionSteps } from "./scheduling";
import { jsonField } from "./json-text";
import type { Db, Q, Steps } from "./db";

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
  only?: { runId: string; guard: (q: Q) => Steps<boolean> };
};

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
    let recovered;
    try {
      recovered = await store.transaction(function* (q) {
        if (only && !(yield* only.guard(q))) return null;
        return yield* recoverCandidateSteps(q, candidate, instanceId, unowned, pass, wake);
      });
    } catch (error) {
      if (isTransientDatabaseError(error)) throw error;
      const { item } = candidate;
      journalCaught(error, "recovery.recoverItems", item.id);
      try {
        await store.transaction((q) =>
          recordSessionActivitySteps(q, {
            sessionId: item.sessionId,
            itemId: item.id,
            kind: "error",
            body: `Paws could not recover ${item.key}. ${journalReason(error)}`,
            sourceKey: `recovery-error:${item.id}:${item.version}`,
            now,
          }),
        );
      } catch (noteError) {
        journalCaught(noteError, "recovery.recordError", item.id);
      }
      continue;
    }
    if (recovered === null) continue;
    taken.push(candidate);
    if (recovered.decision) decisions.push(recovered.decision);
  }
  await store.transaction((q) => finishRecoverySteps(q, taken, now));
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
  if (instanceId !== undefined && candidate.owner !== null)
    yield* cancelLostStartSteps(q, item.id, candidate.owner, pass.now);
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
  yield* finishRecoverySteps(q, taken, now);
  return decisions;
}

function* waitingForRetrySteps(q: Q, item: WorkItemRecord, now: number) {
  return (
    !item.cancelRequested &&
    waitingForRetry(yield* listWaitsSteps(q, [item.id]), item.currentRunId, now)
  );
}

function* decideRecoverySteps(
  q: Q,
  item: WorkItemRecord,
  pass: ReturnType<typeof recoveryPass>,
  wake: { armed: boolean },
): Steps<StartupDecision | null> {
  const { now } = pass;
  if (yield* waitingForRetrySteps(q, item, now)) return null;
  if (yield* closeoutWaitsForExecutionsSteps(q, item)) return null;
  const holds = yield* runnerHoldsWorkSteps(q, item, now);
  if (item.state === "verifying" && !holds)
    yield* stopRunningCloseoutSteps(q, item.id, now, "Paws recovered an interrupted Closeout.");
  const restart = yield* ensureRestartQuestionSteps(q, item, now);
  if (restart.armed) wake.armed = true;
  if (restart.held) return { type: "ask_restart" };
  if (yield* hasParkedWorkSteps(q, item)) return null;
  if (yield* hasPendingAnswerResumeSteps(q, item.id)) return null;
  if (yield* hasPendingTransientRetrySteps(q, item)) return null;
  if (item.state === "recovering" && (yield* hasPendingResumeSteps(q, item, "orphaned")))
    return null;
  const decision = decideStartup({
    itemState: item.state,
    recoveryAttempts: item.recoveryAttempts,
    checkpoint: item.checkpoint,
    runnerHoldsWork: holds,
    mergeCallInFlight: yield* mergeCallInFlightSteps(q, item.id),
    runActive: yield* runActiveSteps(q, item),
    ...(item.resumedAt === null ? {} : { sinceResumeMs: now - item.resumedAt }),
  });
  const followed =
    decision.type === "resume"
      ? (decision.reattach === true || item.state === "recovering") &&
        (yield* hasPendingResumeSteps(q, item, "process_restart"))
      : decision.type === "reverify" &&
        holds &&
        item.state === "verifying" &&
        (yield* hasOpenReverifySteps(q, item.id));
  if (followed && decision.type === "resume" && !decision.reattach)
    yield* markResumedSteps(q, item.id, now);
  if (
    !followed &&
    (yield* applyDecisionSteps(q, item, decision, now, {
      ...(decision.type === "resume" ? { runAt: pass.nextResumeAt() } : {}),
    }))
  )
    wake.armed = true;
  return decision;
}

function* finishRecoverySteps(q: Q, taken: readonly RecoveryCandidate[], now: number): Steps<void> {
  const takenIds = new Set(taken.map(({ item }) => item.id));
  for (const item of yield* listWorkItemsByStatesSteps(q, ["awaiting_input"])) {
    if (takenIds.has(item.id) && item.currentRunId !== null)
      yield* releaseRunCapacitySteps(q, item.currentRunId, now);
  }
}

/* Invariant: The executions have their own recovery, and their end wakes this Closeout. */
function* closeoutWaitsForExecutionsSteps(q: Q, item: WorkItemRecord) {
  if (item.cancelRequested || item.state !== "verifying") return false;
  const { job } = q.t;
  return yield* jobExistsSteps(
    q,
    eq(job.status, "pending"),
    eq(job.queue, JOB_KIND.reverify),
    payloadIs(q, "itemId", item.id),
    isNotNull(jsonField(job.payload, "waitsFor")),
  );
}

function* hasParkedWorkSteps(q: Q, item: WorkItemRecord) {
  if (item.cancelRequested || !["running", "recovering", "verifying"].includes(item.state))
    return false;
  const { job } = q.t;
  return yield* jobExistsSteps(
    q,
    eq(job.status, "pending"),
    inArray(job.queue, [JOB_KIND.start, JOB_KIND.resume, JOB_KIND.reverify]),
    payloadIs(q, "itemId", item.id),
    or(
      isNotNull(jsonField(job.payload, "capacityWait")),
      item.state === "verifying"
        ? and(
            eq(job.queue, JOB_KIND.reverify),
            eq(job.itemVersion, item.version),
            or(
              payloadIs(q, "reason", "closeout_fault"),
              exists(
                q.orm
                  .select({ id: q.t.waitRecord.itemId })
                  .from(q.t.waitRecord)
                  .where(
                    and(
                      eq(q.t.waitRecord.itemId, item.id),
                      inArray(
                        q.t.waitRecord.reason,
                        Object.keys(CLOSEOUT_WAITS) as CloseoutWaitReason[],
                      ),
                    ),
                  ),
              ),
            ),
          )
        : undefined,
    ),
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

function payloadIs(q: Q, key: "itemId" | "reason" | "runId", value: string): SQL {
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

function* hasPendingResumeSteps(q: Q, item: WorkItemRecord, reason: string) {
  const { job } = q.t;
  return yield* jobExistsSteps(
    q,
    eq(job.queue, JOB_KIND.resume),
    eq(job.status, "pending"),
    payloadIs(q, "itemId", item.id),
    payloadIs(q, "reason", reason),
    or(isNull(job.itemVersion), eq(job.itemVersion, item.version)),
    item.currentRunId === null
      ? isNull(jsonField(job.payload, "runId"))
      : payloadIs(q, "runId", item.currentRunId),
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
    if (yield* waitingForRetrySteps(q, item, now)) continue;
    if ((yield* hasParkedWorkSteps(q, item)) || (yield* runnerHoldsWorkSteps(q, item, now)))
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
    if (yield* waitingForRetrySteps(q, item, now)) continue;
    if (!(yield* runActiveSteps(q, item))) continue;
    yield* markRunSteps(q, item.currentRunId!, "lost", now);
    yield* applyWorkItemEventSteps(q, item.id, "lease_expired");
  }
}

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
  if (item.state !== "running" && item.state !== "verifying") return false;
  const runId = yield* itemWorkRunSteps(q, item);
  return (
    runId !== null &&
    ((yield* runnerHoldsRunWorkSteps(q, runId, now, item.cancelRequested)) ||
      (!item.cancelRequested && (yield* publicationHoldsRunSteps(q, runId, now))))
  );
}

const ORPHAN_GRACE_MS = 5 * 60_000;

function progressJobSql(q: Q, now: number): SQL {
  return sql`EXISTS (SELECT 1 FROM job candidate WHERE candidate.payload->>'itemId' = work_item.id
    AND ${currentJobVersion()}
    AND (candidate.status = 'pending' OR (candidate.status = 'running'
      AND (candidate.locked_until > ${now} OR (${claimWhere(q, now, undefined, 1, false)})))))`;
}

function jobPayloadText(q: Q, alias: "job" | "j", key: "itemId" | "retry"): SQL {
  const payload = sql.raw(`${alias}.payload`);
  return sql`(${payload}->>${sql.raw(`'${key}'`)})`;
}

function* jobOwnsProgressSteps(q: Q, itemId: string, now: number): Steps<boolean> {
  const rows = yield* q.all(
    q.orm
      .select({ one: sql`1` })
      .from(q.t.workItem)
      .where(and(eq(q.t.workItem.id, itemId), progressJobSql(q, now))),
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

type RecoveryResult = { ids: string[]; armed: boolean };

function undrivenItem(q: Q, now: number, id: string) {
  const { workItem } = q.t;
  const lastActivity = sql<number>`coalesce(
    (SELECT MAX(j.finished_at) FROM job j WHERE j.payload->>'itemId' = work_item.id),
    ${itemStateSinceSql(q)}, work_item.created_at)`.mapWith(Number);
  return q.orm
    .select({ finished: lastActivity })
    .from(workItem)
    .where(
      and(
        eq(workItem.id, id),
        inArray(workItem.state, ["running", "verifying", "recovering", "merge_queue"]),
        eq(workItem.cancelRequested, 0),
        sql`NOT ${progressJobSql(q, now)}
       AND NOT ${itemTurnOpen(sql`work_item.id`)}
       AND NOT EXISTS (SELECT 1 FROM runner_work w WHERE w.run_id = work_item.current_run_id
         AND w.ended_at IS NULL AND w.lease_until > ${runnerLeaseCutoff(now)})
       AND NOT EXISTS (SELECT 1 FROM job j WHERE j.status IN ('pending', 'running')
         AND j.job_key LIKE ${PUBLISH_BUNDLE_JOB} || ':' || work_item.current_run_id || ':%')
       AND ${lastActivity} <= ${now - ORPHAN_GRACE_MS}`,
      ),
    );
}

function* repairCandidates<T extends { id: string }>(
  q: Q,
  operation: string,
  candidates: readonly T[],
  repair: (tx: Q, row: T) => Steps<RecoveryResult | null>,
  signal?: AbortSignal,
): Steps<RecoveryResult> {
  const ids: string[] = [];
  let armed = false;
  for (const row of candidates) {
    signal?.throwIfAborted();
    try {
      const result = yield* q.transaction(function* (tx) {
        yield* lockSchedulerAdmissionSteps(tx);
        signal?.throwIfAborted();
        const changed = yield* repair(tx, row);
        signal?.throwIfAborted();
        return changed;
      });
      if (result) {
        ids.push(...result.ids);
        armed ||= result.armed;
      }
    } catch (error) {
      signal?.throwIfAborted();
      journalCaught(error, operation, (yield* itemKeySteps(q, row.id)) ?? row.id);
    }
  }
  return { ids, armed };
}

export function* driveItemSteps(
  q: Q,
  id: string,
  now: number,
): Steps<"schedule" | "requeued" | "ask" | null> {
  const found = yield* getWorkItemSteps(q, id, true);
  if (!found || found.cancelRequested) return null;
  if (yield* itemHasOpenQuestionSteps(q, id, found.state === "verifying")) return null;
  if (found.state === "queued") {
    if (yield* jobOwnsProgressSteps(q, id, now)) return null;
    const runId = yield* itemWorkRunSteps(q, found);
    if (runId && (yield* runnerHoldsRunWorkSteps(q, runId, now))) return null;
    return "schedule";
  }
  const orphan = yield* q.one(undrivenItem(q, now, id));
  if (!orphan) return null;
  const runless = yield* runlessSinceSteps(q, found, orphan.finished);
  if (runless !== null && runless > now - RUNLESS_BREACH_MS) return null;
  if (runless !== null && (yield* runlessRestartedSteps(q, id, now))) {
    journal(`item ${found.key} is running without an active run again; asking`);
    return (yield* applyDecisionSteps(q, found, { type: "ask_restart" }, now)) ? "ask" : null;
  }
  if (runless !== null)
    journal(
      `item ${found.key} is running without an active run or a pending start for 10 minutes; starting a fresh run`,
    );
  const hold = yield* ensureRestartQuestionSteps(q, found, now);
  if (hold.held) return hold.armed ? "ask" : null;
  if (found.state === "merge_queue" && (yield* mergeCallInFlightSteps(q, id))) {
    const queued = yield* applyDecisionSteps(
      q,
      found,
      { type: "keep_place", mergeCallInFlight: true },
      now,
    );
    return queued ? "requeued" : null;
  }
  if (
    found.state === "merge_queue" &&
    found.delivery === "merge" &&
    found.acceptedHead &&
    found.checkpoint?.phase === "merge_queue" &&
    found.checkpoint.wipCommit === found.acceptedHead &&
    !(yield* runActiveSteps(q, found))
  ) {
    const merge = yield* queueMergeSteps(q, {
      itemId: id,
      jobKey: `merge:pickup:${id}:${now}`,
      payload: { head: found.acceptedHead, summary: "Closeout accepted." },
      now,
    });
    return merge?.armed ? "requeued" : null;
  }
  const item =
    found.state === "merge_queue"
      ? yield* applyWorkItemEventSteps(q, id, "lease_expired", { now })
      : found;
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
  if (!inserted) return null;
  yield* recordSessionActivitySteps(q, {
    sessionId: item.sessionId,
    itemId: item.id,
    kind: "thought",
    body: `Nothing was moving ${item.key} forward, so Paws picked it up again.`,
    sourceKey: `post:${key}`,
    now,
  });
  return "requeued";
}

const UNPLACED_RUN_MS = 2 * 60_000;

function unplacedRuns(q: Q, now: number, id?: string) {
  return q.orm
    .select({ id: sql<string>`i.id`, runId: sql<string | null>`i.current_run_id` })
    .from(sql`work_item i`)
    .where(
      sql`i.state = 'running'${id === undefined ? sql`` : sql` AND i.id=${id}`} AND i.cancel_requested = 0
       AND (SELECT MAX(e.at) FROM work_item_event e WHERE e.item_id = i.id) < ${now - UNPLACED_RUN_MS}
       AND NOT EXISTS (SELECT 1 FROM runner_work w WHERE w.run_id = i.current_run_id)
       AND NOT EXISTS (SELECT 1 FROM runner_command c WHERE c.run_id = i.current_run_id)
       AND NOT EXISTS (SELECT 1 FROM job j WHERE ${jobPayloadText(q, "j", "itemId")} = i.id
         AND j.status = 'running' AND (j.locked_until IS NULL OR j.locked_until > ${now}))
       AND EXISTS (SELECT 1 FROM job j WHERE ${jobPayloadText(q, "j", "itemId")} = i.id
         AND j.status = 'pending' AND j.queue IN (${JOB_KIND.start}, ${JOB_KIND.resume}))`,
    );
}

export function* requeueUnplacedRunsSteps(
  q: Q,
  now: number,
  signal?: AbortSignal,
): Steps<RecoveryResult> {
  const rows = yield* q.all(unplacedRuns(q, now));
  return yield* repairCandidates(
    q,
    "work.recovery.unplaced",
    rows,
    function* (tx, { id, runId }) {
      const found = yield* getWorkItemSteps(tx, id, true);
      if (!found || found.currentRunId !== runId || !(yield* tx.one(unplacedRuns(tx, now, id))))
        return null;
      if (yield* waitingForRetrySteps(tx, found, now)) return null;
      const pending = yield* pendingRestartHandoffSteps(tx, id);
      yield* applyWorkItemEventSteps(tx, id, "lease_expired", { now });
      const item = yield* getWorkItemSteps(tx, id);
      const restarted = yield* restartSteps(tx, item!, {
        reason: "follow_up",
        body: pending.handoff ?? UNPLACED_HANDOFF,
        now,
        ...(pending.limit === undefined ? {} : { limit: pending.limit }),
        ...(pending.spendSplit ? { carried: { spendSplit: pending.spendSplit } } : {}),
      });
      if (!restarted) return null;
      journal(`item ${found.key} was running without a runner; queued it again`);
      return { ids: [id], armed: restarted.armed };
    },
    signal,
  );
}

const UNPLACED_HANDOFF = "Start the task once a runner is available.";

function strandedRuns(q: Q, now: number, id?: string, jobId?: number) {
  const cutoff = jobId === undefined ? now - UNPLACED_RUN_MS : now + 1;
  return q.orm
    .select({
      id: sql<string>`i.id`,
      runId: sql<string>`r.id`,
    })
    .from(sql`work_item i JOIN run r ON r.id = i.current_run_id`)
    .where(
      sql`i.state = 'queued' AND i.cancel_requested = 0${id === undefined ? sql`` : sql` AND i.id = ${id}`}
         AND r.status IN ('active', 'provisioning') AND r.created_at < ${cutoff}
         AND NOT EXISTS (SELECT 1 FROM work_item_event e WHERE e.item_id = i.id AND e.at >= ${cutoff})
         AND NOT EXISTS (SELECT 1 FROM runner_work w WHERE w.run_id = r.id)
         AND NOT EXISTS (SELECT 1 FROM runner_command c WHERE c.run_id = r.id)
         AND NOT EXISTS (SELECT 1 FROM job j WHERE ${jobPayloadText(q, "j", "itemId")} = i.id
           AND j.id <> ${jobId ?? -1}
           AND ((j.status = 'running' AND (j.locked_until IS NULL OR j.locked_until > ${now})
             AND j.queue IN (${JOB_KIND.start}, ${JOB_KIND.resume}, ${JOB_KIND.reverify}))
           OR (j.status = 'pending' AND j.queue = ${JOB_KIND.reverify})))`,
    );
}

export function* releaseStrandedQueuedRunsSteps(
  q: Q,
  now: number,
  interrupted?: { itemId: string; jobId: number },
  signal?: AbortSignal,
): Steps<RecoveryResult> {
  const rows = yield* q.all(strandedRuns(q, now, interrupted?.itemId, interrupted?.jobId));
  function* release(tx: Q, { id, runId }: (typeof rows)[number]) {
    const found = yield* getWorkItemSteps(tx, id, true);
    if (
      !found ||
      found.currentRunId !== runId ||
      !(yield* tx.one(strandedRuns(tx, now, id, interrupted?.jobId)))
    )
      return null;
    yield* markRunSteps(tx, runId, "lost", now);
    if (!interrupted) yield* dropSchedulerAdmissionSteps(tx, id);
    journal(`item ${found.key} was queued with an active run and no work; released it`);
    return { ids: [id], armed: false };
  }
  if (interrupted) return (rows[0] && (yield* release(q, rows[0]))) || { ids: [], armed: false };
  return yield* repairCandidates(q, "work.recovery.stranded", rows, release, signal);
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

/* Invariant: Close abandoned runner work once per scheduler dispatch. Live job owners handle
 * their own runner failures; delivered results remain available for import. The item follows its
 * existing lease-expiry transition atomically with the run and slot cleanup.
 */
function expiredLeases(q: Q, now: number, runId?: string) {
  const cutoff = runnerLeaseCutoff(now);
  return q.orm
    .select({
      id: sql<string>`r.item_id`,
      runId: sql<string>`w.run_id`,
      generation: sql<number>`w.generation`.mapWith(Number),
      commandId: sql<string>`w.command_id`,
    })
    .from(sql`runner_work w JOIN run r ON r.id = w.run_id`)
    .where(
      sql`w.ended_at IS NULL AND w.lease_until <= ${cutoff}${runId === undefined ? sql`` : sql` AND w.run_id = ${runId}`}
           AND (EXISTS (SELECT 1 FROM work_execution own
             WHERE own.execution_id=w.execution_id AND own.purpose <> 'implement') OR NOT EXISTS (
             SELECT 1 FROM job j WHERE ${jobPayloadText(q, "j", "itemId")}=r.item_id
             AND j.status='running' AND (j.locked_until IS NULL OR j.locked_until> ${now})))
           AND r.status IN ('active', 'provisioning')
           AND NOT EXISTS (SELECT 1 FROM runner_result result
             WHERE result.run_id=w.run_id AND result.generation=w.generation
               AND result.command_id=w.command_id)`,
    );
}

export function* closeExpiredRunnerLeasesSteps(
  q: Q,
  now: number,
  runId?: string,
  signal?: AbortSignal,
): Steps<RecoveryResult> {
  if (runId === undefined) {
    const candidates = yield* q.all(expiredLeases(q, now));
    return yield* repairCandidates(
      q,
      "runner.leases",
      candidates,
      (tx, row) => closeLeaseSteps(tx, now, row.runId, row.generation),
      signal,
    );
  }
  return yield* closeLeaseSteps(q, now, runId);
}

/* Invariant: Locks the item, then the execution, then the machine's row, and only then believes that the lease expired. */
function* closeLeaseSteps(
  q: Q,
  now: number,
  runId: string,
  generation?: number,
): Steps<RecoveryResult> {
  const { runnerWork, runnerWorkGrant } = q.t;
  const none = { ids: [], armed: false };
  const run = yield* getRunSteps(q, runId);
  if (!run) return none;
  const item = yield* getWorkItemSteps(q, run.itemId, true);
  const executionId = yield* runExecutionSteps(q, runId);
  if (executionId) yield* lockExecutionSteps(q, executionId);
  const row = yield* q.one(expiredLeases(q, now, runId).for("update", { skipLocked: true }));
  if (!row || (generation !== undefined && row.generation !== generation)) return none;
  if (yield* publicationHoldsRunSteps(q, runId, now, row.generation)) return none;
  const failed = "The runner stopped answering.";
  const turn = yield* lockOpenTurnSteps(q, runId);
  if (executionId && !turn) {
    const came = yield* answerExecutionSteps(q, executionId, row.commandId, { failed }, now);
    if (came === "saved") return { ids: [runId], armed: true };
  }
  const working = item !== null && (yield* itemWorkRunSteps(q, item)) === runId;
  if (working && (yield* waitingForRetrySteps(q, item, now))) return none;
  const current = working && ["running", "verifying", "merge_queue"].includes(item.state);
  if (current && !keepsVerification(item))
    yield* applyWorkItemEventSteps(q, item.id, "lease_expired");
  yield* q.exec(
    q.orm
      .update(runnerWork)
      .set({ endedAt: now })
      .where(and(eq(runnerWork.runId, runId), isNull(runnerWork.endedAt))),
  );
  yield* q.exec(q.orm.delete(runnerWorkGrant).where(eq(runnerWorkGrant.runId, runId)));
  yield* endTurnSteps(q, turn, { failed }, now);
  yield* markRunSteps(q, runId, "lost", now);
  const armed = current && (yield* followExpiredLeaseSteps(q, item, row.generation, now));
  return { ids: [runId], armed };
}

export async function closeExpiredRunnerLeases(store: Db, now: number): Promise<string[]> {
  const result = await store.run((q) => closeExpiredRunnerLeasesSteps(q, now));
  if (result.armed) emitJobReady(store);
  return result.ids;
}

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
