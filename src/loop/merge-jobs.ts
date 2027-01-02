import type { CodeHostDelivery, HostDeliveryDetail } from "../plugins";
import { liftStartupPausesSteps } from "../intake";
import { journalCaught } from "../journal";
import {
  type CloseoutResult,
  type MergeReason,
  JOB_KIND,
  TIME_LIMIT_MERGE,
  repositoryIdOf,
} from "../core";
import {
  markedReadySteps,
  armCiWakeSteps,
  mergeWaitsSteps,
  saveMergeWaitSteps,
  parkVerificationSteps,
  enqueueJobOnceSteps,
  type NewJob,
  ciWaitingJobsSteps,
  getJob,
  githubDeliveryRecordedSteps,
  openMergeJobsSteps,
  applyWorkItemEventSteps,
  emitJobReady,
  jobVersionCurrentSteps,
  queueMergeSteps,
  getWorkItemSteps,
  getWorkItemRepositorySteps,
  getConfirmedRemoteMergeSteps,
  nudgeJobRunAtSteps,
  saveCheckpointSteps,
  saveCheckRecordSteps,
  parkLeasedJob,
  parkLeasedJobSteps,
  recordGitHubDeliverySteps,
  retryLeasedJobSteps,
  returnToMergeQueueSteps,
  type Job,
  type Q,
  type Steps,
  type RunnerCapacityWaitState,
  markCloseoutAcceptedSteps,
  wakeFlowSteps,
  wakeCiWaitSteps,
  type Db,
  itemWorkspaceGitHubMembersSteps,
} from "../db";
import { MERGE_CI_ASK_AFTER_MS, MergeCallError, githubQueueWatch, mainMovedSteps } from "../merge";
import type { CheckRecord } from "../closeout";
import { enqueueItemCiSteps } from "./item-ci";
import { askSteps } from "./operations";
import {
  feedbackDelivery,
  feedbackItemSteps,
  itemForPullSteps,
  prepareCommentDelivery,
  prepareFeedbackTrust,
  type PullCommentFilter,
} from "./pull-comments";
import { recordReviewDeliverySteps } from "./pull-reviews";
import { worktreeBranch } from "./sources";
import { outsidePushDelivery, outsidePushFollowUp, outsidePushSteps } from "./outside-push";
import { resumeToolchainWaitsSteps, toolchainMerge } from "./toolchain-merged";
import { completeWithoutPullSteps } from "./nothing-to-publish";

export const MERGE_OWNER_POLL_MS = 5_000;

export async function waitForMergeTurn(
  store: Db,
  job: Job,
  now: number,
  delayMs = MERGE_OWNER_POLL_MS,
  wait?:
    | "github_missing"
    | "github_unavailable"
    | { reason: MergeReason; line: string | null; until?: number },
): Promise<"parked" | "lost"> {
  if (job.queue === JOB_KIND.reverify && typeof wait === "string")
    return (await store.transaction((q) =>
      parkVerificationSteps(q, job, now, now + delayMs, { reason: wait }),
    ))
      ? "parked"
      : "lost";
  const runAt = now + delayMs;
  const payload = payloadRecord(job.payload);
  return store.transaction(function* (q) {
    const parked = yield* parkLeasedJobSteps(q, job, {
      runAt,
      payload,
      attempts: job.attempts - 1,
      now,
    });
    if (!parked) return "lost";
    if (
      typeof wait === "object" &&
      job.queue === JOB_KIND.merge &&
      typeof payload.itemId === "string"
    ) {
      const repository = yield* getWorkItemRepositorySteps(q, payload.itemId);
      yield* saveMergeWaitSteps(q, payload.itemId, wait.reason, wait.line, now, runAt, {
        repository: repository && repositoryIdOf(repository),
        ...(wait.until === undefined ? {} : { until: wait.until }),
      });
    }
    return "parked";
  });
}

const GITHUB_RATE_LIMIT_MARGIN_MS = 30_000;
const GITHUB_RATE_LIMIT_SPREAD_MS = 60_000;

function githubRateLimitRunAt(resetAt: number, now: number, jobId: number): number {
  return (
    Math.max(resetAt, now) +
    GITHUB_RATE_LIMIT_MARGIN_MS +
    ((jobId * 1_000) % GITHUB_RATE_LIMIT_SPREAD_MS)
  );
}

export async function waitForGitHubRateLimit(
  store: Db,
  job: Job,
  resetAt: number,
  now: number,
): Promise<"parked" | "lost"> {
  const runAt = githubRateLimitRunAt(resetAt, now, job.id);
  const { pushOutage: _, ...payload } = payloadRecord(job.payload);
  delete payload.ciWaitChecks;
  return waitForMergeTurn(store, { ...job, payload }, now, runAt - now, {
    reason: "rate_limit",
    line: null,
    until: Math.max(resetAt, now),
  });
}

export async function waitForRunnerSlot(
  store: Db,
  job: Job,
  now: number,
  delayMs: number,
  capacityWait: RunnerCapacityWaitState,
): Promise<"parked" | "lost"> {
  const payload = { ...payloadRecord(job.payload), capacityWait };
  if (job.queue === JOB_KIND.reverify) {
    const reason = capacityWait.runnerFault
      ? "verification_runner_fault"
      : capacityWait.reason
        ? "model_not_offered"
        : capacityWait.runnerIds.length
          ? "no_free_capacity"
          : "no_runner";
    return (await store.transaction((q) =>
      parkVerificationSteps(q, job, now, now + delayMs, { reason }, payload),
    ))
      ? "parked"
      : "lost";
  }
  return (await parkLeasedJob(store, job, {
    runAt: now + delayMs,
    payload,
    attempts: job.attempts - 1,
    now,
  }))
    ? "parked"
    : "lost";
}

export async function retryMergeLater(
  store: Db,
  job: Job,
  now: number,
  delayMs: number,
  error: unknown,
  payload?: unknown,
): Promise<boolean> {
  const attempts = error instanceof MergeCallError ? Math.max(0, job.attempts - 1) : job.attempts;
  return await store.run((q) =>
    retryLeasedJobSteps(q, job, now + delayMs, error, attempts, payload),
  );
}

export const MERGE_FAILURE_ASK_AFTER = 3;

export function mergeFailureStreak(
  job: Job,
  message: string | null,
): { payload: Record<string, unknown>; count: number } {
  const payload = payloadRecord(job.payload);
  const previous = payload.mergeFailure as { message?: unknown; count?: unknown } | undefined;
  delete payload.mergeFailure;
  if (message === null) return { payload, count: 0 };
  const count =
    previous?.message === message && typeof previous.count === "number" ? previous.count + 1 : 1;
  return { payload: { ...payload, mergeFailure: { message, count } }, count };
}

export function mainCommitRepository({ repository, detail }: CodeHostDelivery): string | null {
  if (detail.kind === "branch" && !detail.deleted && detail.branch === detail.defaultBranch)
    return repository;
  return detail.kind === "change" &&
    detail.action === "merged" &&
    detail.defaultBranch !== null &&
    detail.base === detail.defaultBranch
    ? repository
    : null;
}

export async function acceptCodeHostDelivery(
  store: Db,
  delivery: CodeHostDelivery,
  now: number,
  comments?: PullCommentFilter,
  followUp?: (itemId: string, body: string) => boolean | Promise<boolean>,
): Promise<boolean> {
  /* Invariant: Avoid provider callbacks for successful duplicates. The transactional insert
   * remains authoritative when another connection accepts this delivery after the read.
   */
  if (await store.run((q) => githubDeliveryRecordedSteps(q, delivery.deliveryId))) {
    if (await store.transaction((q) => enqueueItemCiSteps(q, delivery, now))) emitJobReady(store);
    return false;
  }
  /* Invariant: Callbacks can resolve credentials and start an identity-cache refresh. Run them
   * before taking the write lock; only synchronous database effects belong below.
   */
  const { repository, detail, pullNumber } = delivery;
  const feedback = feedbackDelivery(delivery);
  const wait =
    feedback?.source === "review" ? await comments?.commentWait?.(feedback.repository) : undefined;
  const existingItem = feedback ? await store.run((q) => feedbackItemSteps(q, feedback)) : null;
  const trust =
    feedback && existingItem && comments
      ? await prepareFeedbackTrust(feedback.repository, [feedback.feedback.actor], comments, () =>
          store.run((q) => itemWorkspaceGitHubMembersSteps(q, existingItem.id)),
        )
      : undefined;
  const recordComment =
    feedback && existingItem
      ? await prepareCommentDelivery(feedback, now, comments, trust, wait)
      : null;
  const pushed = outsidePushDelivery(delivery);
  const appLogin = pushed ? (comments?.appLogin(repositoryIdOf(pushed)) ?? null) : null;
  const accepted = await store.transaction(function* (q) {
    if (!(yield* recordGitHubDeliverySteps(q, delivery, now))) return null;
    if (
      detail.kind === "change" &&
      (detail.action === "ready" || detail.action === "draft") &&
      repository &&
      pullNumber
    ) {
      const [owner, repo] = repository.split("/");
      const item = owner && repo ? yield* itemForPullSteps(q, owner, repo, pullNumber) : null;
      // Invariant: Converting a ready PR back to draft leaves the next ready mark to a person.
      if (item) yield* markedReadySteps(q, item.id, pullNumber, now, detail.action === "draft");
    }
    const review = yield* recordReviewDeliverySteps(
      q,
      existingItem ? feedback : null,
      now,
      wait,
      trust,
    );
    const comment = recordComment ? yield* recordComment(q) : null;
    const moved = mainCommitRepository(delivery);
    if (moved) yield* liftStartupPausesSteps(q, moved, "main moved");
    const main =
      detail.kind === "branch"
        ? detail.commit
        : detail.kind === "change"
          ? detail.mergeCommit
          : null;
    const swept = moved ? yield* mainMovedSteps(q, { repository: moved, main, now }) : false;
    const outside = pushed ? yield* outsidePushSteps(q, pushed, appLogin, now) : null;
    const toolchain = toolchainMerge(delivery);
    const resumed = toolchain
      ? yield* resumeToolchainWaitsSteps(q, store, toolchain, delivery.deliveryId, now)
      : [];
    const ciHistory = yield* enqueueItemCiSteps(q, delivery, now);
    const facts = wakeTargets(detail);
    const canMatchMerge =
      facts !== null || detail.kind === "queue" || (detail.kind === "branch" && moved !== null);
    for (const job of canMatchMerge ? yield* openMergeJobsSteps(q) : []) {
      const payload = payloadRecord(JSON.parse(job.payload));
      if (!(yield* jobVersionCurrentSteps(q, job))) continue;
      const item =
        typeof payload.itemId === "string" ? yield* getWorkItemSteps(q, payload.itemId) : null;
      const matches =
        detail.kind === "queue"
          ? githubQueueWatch(payload)?.queued === true
          : detail.kind === "branch" ||
            (facts &&
              ((facts.head !== null &&
                (payload.head === facts.head || payload.ciWaitHead === facts.head)) ||
                (item !== null && facts.branches.includes(worktreeBranch(item)))));
      if (!matches) continue;
      if (!(yield* matchesRepository(q, repository, item?.id))) continue;
      if (item && (yield* waitsForRateLimit(q, item.id, now))) continue;
      yield* nudgeJobRunAtSteps(q, job.id, now);
    }
    const woken: number[] = [];
    if (facts)
      for (const waiting of yield* ciWaitingJobsSteps(q)) {
        const item = waiting.itemId ? yield* getWorkItemSteps(q, waiting.itemId) : null;
        if (
          (waiting.head !== null && waiting.head === facts.head) ||
          (item !== null && facts.branches.includes(worktreeBranch(item)))
        ) {
          if (!(yield* matchesRepository(q, repository, item?.id))) continue;
          yield* wakeCiWaitSteps(q, waiting.id, now);
          woken.push(waiting.id);
        }
      }
    return {
      ready:
        review.enqueued || comment?.enqueued === true || swept || resumed.length > 0 || ciHistory,
      outside,
      woken,
    };
  });
  if (accepted === null) return false;
  if (accepted.ready || accepted.outside?.jobReady) emitJobReady(store);
  for (const jobId of accepted.woken) for (const wake of ciWakes.get(jobId) ?? []) wake();
  if (accepted.outside?.running && followUp)
    await Promise.resolve(
      followUp(accepted.outside.itemId, outsidePushFollowUp(accepted.outside)),
    ).catch((error: unknown) => journalCaught(error, "mergeJobs.outsidePush.followUp", null));
  return true;
}

export const CI_WAKE_CHECK_MS = 10_000;

const ciWakes = new Map<number, Set<() => void>>();

export async function armCiWake(store: Db, jobId: number, head: string | null): Promise<void> {
  await store.run((q) => armCiWakeSteps(q, jobId, head));
}

export async function waitForCiWake(
  store: Db,
  jobId: number,
  head: string,
  ms: number,
  sleep: (ms: number, wake: AbortSignal) => Promise<void>,
): Promise<void> {
  const woke = new AbortController();
  const wake = () => woke.abort();
  const wakes = ciWakes.get(jobId) ?? new Set();
  ciWakes.set(jobId, wakes.add(wake));
  try {
    for (let left = ms; left > 0 && !woke.signal.aborted; left -= CI_WAKE_CHECK_MS) {
      const job = await getJob(store, jobId);
      const ciWake = payloadRecord(payloadRecord(job?.payload).ciWake);
      if (job?.status !== "running" || typeof ciWake.wokeAt === "number") return;
      await sleep(Math.min(left, CI_WAKE_CHECK_MS), woke.signal);
    }
  } finally {
    wakes.delete(wake);
    if (wakes.size === 0) ciWakes.delete(jobId);
    await armCiWake(store, jobId, head);
  }
}

function* matchesRepository(q: Q, repository: string | null, itemId: string | undefined) {
  // Why: Some deliveries name only a commit or branch. They can prompt a re-read but never pass a check.
  if (repository === null) return true;
  if (!itemId) return false;
  const bound = yield* getWorkItemRepositorySteps(q, itemId);
  return bound !== null && repositoryIdOf(bound).toLowerCase() === repository.toLowerCase();
}

function wakeTargets(detail: HostDeliveryDetail) {
  if (
    detail.kind === "checks" &&
    detail.completed &&
    detail.source !== "workflow" &&
    (detail.source !== "run" || detail.failed) &&
    (detail.commit || detail.branches.length)
  )
    return { head: detail.commit, branches: detail.branches };
  if (
    ((detail.kind === "change" && detail.action !== "other") ||
      (detail.kind === "feedback" && detail.source !== "conversation")) &&
    (detail.head || detail.branch)
  )
    return { head: detail.head, branches: detail.branch ? [detail.branch] : [] };
  return null;
}

function* waitsForRateLimit(q: Q, itemId: string, now: number) {
  const wait = (yield* mergeWaitsSteps(q, [itemId])).get(itemId);
  return wait?.reason === "rate_limit" && wait.lookAt !== null && now < wait.lookAt;
}

function payloadRecord(payload: unknown): Record<string, unknown> {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return {};
  return { ...(payload as Record<string, unknown>) };
}

type VerifiedMerge = {
  itemId: string;
  head: string;
  summary: string;
  result?: CloseoutResult;
  rulecheckParagraph?: string;
  now: number;
  reverifyJobId?: number;
};

function* enqueueVerifiedMergeSteps(q: Q, input: VerifiedMerge) {
  const suffix = input.reverifyJobId === undefined ? "" : `:reverify:${input.reverifyJobId}`;
  const jobKey = `merge:${input.itemId}:${input.head}${suffix}`;
  const payload = {
    itemId: input.itemId,
    summary: input.summary,
    head: input.head,
    ...(input.result ? { result: input.result } : {}),
    ...(input.rulecheckParagraph ? { rulecheckParagraph: input.rulecheckParagraph } : {}),
  };
  return yield* queueMergeSteps(q, {
    itemId: input.itemId,
    jobKey,
    payload,
    now: input.now,
    rearm: true,
  });
}

export async function enqueueVerifiedMerge(store: Db, input: VerifiedMerge): Promise<number> {
  const queued = await store.transaction((q) => enqueueVerifiedMergeSteps(q, input));
  if (queued === null) throw new Error("Work on a local folder is never merged");
  if (queued.armed) emitJobReady(store);
  return queued.id;
}

/* Invariant: What reports an accepted review is saved together with the acceptance. */
type ReviewReport = { reviewJob?: NewJob; reviewEvents?: (q: Q) => Steps<void> };

function* reportReviewSteps(q: Q, { reviewJob, reviewEvents }: ReviewReport) {
  if (reviewJob) yield* enqueueJobOnceSteps(q, reviewJob);
  if (reviewEvents) yield* reviewEvents(q);
}

export type VerificationOwner = { version: number; runId: string | null };

function* applyCloseoutAcceptanceSteps(
  q: Q,
  {
    itemId,
    expected,
    head,
    now,
    record,
    ...report
  }: Omit<VerifiedMerge, "summary"> &
    ReviewReport & { expected: VerificationOwner; record?: CheckRecord },
) {
  const current = yield* getWorkItemSteps(q, itemId);
  if (
    !current ||
    current.cancelRequested ||
    (yield* getConfirmedRemoteMergeSteps(q, itemId)) !== null ||
    current.version !== expected.version ||
    current.currentRunId !== expected.runId ||
    (current.state !== "verifying" && current.state !== "merge_queue")
  )
    return false;
  // Why: A local item is finished here. Its owner still has to accept the branch, so `delivered_head` stays null.
  if (current.delivery === "local_branch") {
    if (yield* completeWithoutPullSteps(q, itemId, now, "verifying")) {
      yield* markCloseoutAcceptedSteps(q, itemId, head);
      if (record) yield* saveCheckRecordSteps(q, { itemId, record, now });
      yield* reportReviewSteps(q, report);
    }
    return false;
  }
  if (current.state === "verifying")
    yield* applyWorkItemEventSteps(q, current.id, "closeout_accepted");
  if (record) yield* saveCheckRecordSteps(q, { itemId, record, now });
  yield* reportReviewSteps(q, report);
  return true;
}

export async function acceptCloseout(
  store: Db,
  input: {
    itemId: string;
    expected: VerificationOwner;
    base: string;
    head: string;
    summary: string;
    result?: CloseoutResult;
    record?: CheckRecord;
    rulecheckParagraph?: string;
    now: number;
    reverifyJobId?: number;
  } & ReviewReport,
): Promise<number | null> {
  const accepted = await store.transaction(function* (q) {
    if (!(yield* applyCloseoutAcceptanceSteps(q, input))) return null;
    yield* markCloseoutAcceptedSteps(q, input.itemId, input.head);
    // Why: A rebased commit can pass while the work stays in the merge queue, so no change of its state tells the flow.
    yield* wakeFlowSteps(q, input.itemId, `accepted:${input.head}`, input.now);
    const item = yield* getWorkItemSteps(q, input.itemId);
    yield* saveCheckpointSteps(q, input.itemId, {
      ...item?.checkpoint,
      phase: "merge_queue",
      baseSha: input.base,
      wipCommit: input.head,
    });
    if (input.reverifyJobId === undefined) yield* returnToMergeQueueSteps(q, input.itemId);
    return yield* enqueueVerifiedMergeSteps(q, {
      itemId: input.itemId,
      head: input.head,
      summary: input.summary,
      result: input.result,
      rulecheckParagraph: input.rulecheckParagraph,
      now: input.now,
      reverifyJobId: input.reverifyJobId,
    });
  });
  if (accepted?.armed || input.reviewJob) emitJobReady(store);
  return accepted?.id ?? null;
}

export const SLOW_CI_REASON = "ci_slow";

export async function askAboutSlowCi(
  store: Db,
  itemId: string,
  input: { checks: string; neverStarted?: boolean; now: number },
): Promise<boolean> {
  return await store.transaction(function* (q) {
    const item = yield* getWorkItemSteps(q, itemId);
    if (!item || item.cancelRequested || item.state !== "merge_queue") return false;
    const hours = Math.round(MERGE_CI_ASK_AFTER_MS / (60 * 60_000));
    yield* askSteps(
      q,
      { itemId, runId: item.currentRunId, sessionId: item.sessionId, version: item.version },
      "time-limit",
      [
        input.neverStarted
          ? "GitHub started no pull_request CI run on the accepted head within 10 minutes, so Paws hasn't merged it; merge or stop?"
          : `GitHub CI is still pending ${hours} hours after it started on the accepted head; merge or stop?`,
        input.checks,
        `The accepted work is on branch \`${item.branchName || worktreeBranch(item)}\`.`,
        `${TIME_LIMIT_MERGE} keeps waiting for CI and merges once it passes, without another agent turn. Stop ends the task without merging: the branch and its pull request stay.`,
      ].join("\n\n"),
      { options: [TIME_LIMIT_MERGE, "Stop"], reason: SLOW_CI_REASON, now: input.now },
    );
    return true;
  });
}
