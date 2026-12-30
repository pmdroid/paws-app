import { journalCaught } from "../journal";
import { type MergeReason, JOB_KIND, TIME_LIMIT_MERGE, repositoryIdOf } from "../core";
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
  wakeCiWaitSteps,
  type Db,
  itemWorkspaceGitHubMembersSteps,
} from "../db";
import {
  MERGE_CI_ASK_AFTER_MS,
  MergeCallError,
  PULL_RUN_MISSING,
  githubQueueWatch,
  mainMovedSteps,
  type QueueConflictSweep,
} from "../merge";
import { enqueueItemCiSteps } from "./item-ci";
import { askSteps } from "./operations";
import {
  itemForPullSteps,
  prepareCommentDelivery,
  prepareFeedbackTrust,
  type PullCommentFilter,
} from "./pull-comments";
import { itemForBranchSteps, recordReviewDeliverySteps } from "./pull-reviews";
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
  wait?: "github_missing" | "github_unavailable" | { reason: MergeReason; line: string },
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
  const clock = new Date(Math.max(resetAt, now)).toISOString().slice(11, 16);
  const message = `Waiting for GitHub's API rate limit to reset at ${clock} UTC`;
  const runAt = githubRateLimitRunAt(resetAt, now, job.id);
  const { pushOutage: _, ...payload } = payloadRecord(job.payload);
  delete payload.ciWaitChecks;
  return waitForMergeTurn(store, { ...job, payload }, now, runAt - now, {
    reason: "rate_limit",
    line: message,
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

type Delivery = { deliveryId: string; event: string; payload: string; body?: unknown };

function deliveryBody({ body, payload }: Delivery): unknown {
  return body !== undefined ? body : JSON.parse(payload);
}

export async function acceptGitHubDelivery(
  store: Db,
  delivery: Delivery,
  now: number,
  comments?: PullCommentFilter,
  followUp?: (itemId: string, body: string) => boolean | Promise<boolean>,
): Promise<boolean> {
  /* Invariant: Avoid provider callbacks for successful duplicates. The transactional insert
   * remains authoritative when another connection accepts this delivery after the read.
   */
  if (await store.run((q) => githubDeliveryRecordedSteps(q, delivery.deliveryId))) {
    const body = deliveryBody(delivery);
    if (await store.transaction((q) => enqueueItemCiSteps(q, delivery.event, body, now)))
      emitJobReady(store);
    return false;
  }
  const body = deliveryBody(delivery);
  /* Invariant: Callbacks can resolve credentials and start an identity-cache refresh. Run them
   * before taking the write lock; only synchronous database effects belong below.
   */
  const reviewed = delivery.event === "pull_request_review" ? reviewedRepository(body) : undefined;
  const wait = reviewed === undefined ? undefined : await comments?.commentWait?.(reviewed);
  const trust = comments ? await deliveryTrust(store, delivery.event, body, comments) : null;
  const recordComment = await prepareCommentDelivery(delivery.event, body, now, comments, {
    owned: (target) =>
      store.run(function* (q) {
        const { owner, repo } = target;
        const item =
          "branch" in target
            ? yield* itemForBranchSteps(q, owner, repo, target.branch)
            : yield* itemForPullSteps(q, owner, repo, target.pullNumber);
        return item !== null;
      }),
    ...(reviewed === undefined ? {} : { wait }),
    trust,
  });
  const pushed = outsidePushDelivery(delivery.event, body);
  const appLogin = pushed ? (comments?.appLogin(repositoryIdOf(pushed)) ?? null) : null;
  const accepted = await store.transaction(function* (q) {
    if (!(yield* recordGitHubDeliverySteps(q, { ...delivery, body }, now))) return null;
    if (delivery.event === "pull_request") {
      const payload = payloadRecord(body);
      const { action } = payload;
      const number = payloadRecord(payload.pull_request).number;
      const fullName = payloadRecord(payload.repository).full_name;
      if (
        (action === "ready_for_review" || action === "converted_to_draft") &&
        typeof number === "number" &&
        typeof fullName === "string"
      ) {
        const [owner, repo] = fullName.split("/");
        const item = owner && repo ? yield* itemForPullSteps(q, owner, repo, number) : null;
        // Invariant: Converting a ready PR back to draft leaves the next ready mark to a person.
        if (item) yield* markedReadySteps(q, item.id, number, now, action === "converted_to_draft");
      }
    }
    const review = yield* recordReviewDeliverySteps(q, delivery.event, body, now, wait, trust);
    const comment = recordComment ? yield* recordComment(q) : null;
    const moved = mainMove(delivery.event, body);
    const swept = moved ? yield* mainMovedSteps(q, { ...moved, now }) : false;
    const outside = pushed ? yield* outsidePushSteps(q, pushed, appLogin, now) : null;
    const toolchain = toolchainMerge(delivery.event, body);
    const resumed = toolchain
      ? yield* resumeToolchainWaitsSteps(q, store, toolchain, delivery.deliveryId, now)
      : [];
    const ciHistory = yield* enqueueItemCiSteps(q, delivery.event, body, now);
    const facts = deliveryFacts(delivery.event, body);
    const hasFacts = facts.shas.size > 0 || facts.branches.size > 0;
    const canMatchMerge =
      hasFacts || delivery.event === "merge_group" || (delivery.event === "push" && moved !== null);
    for (const job of canMatchMerge ? yield* openMergeJobsSteps(q) : []) {
      const payload = payloadRecord(JSON.parse(job.payload));
      if (!(yield* jobVersionCurrentSteps(q, job))) continue;
      const item =
        typeof payload.itemId === "string" ? yield* getWorkItemSteps(q, payload.itemId) : null;
      const bound =
        moved && delivery.event === "push" && item !== null
          ? yield* getWorkItemRepositorySteps(q, item.id)
          : null;
      const matches =
        delivery.event === "merge_group"
          ? githubQueueWatch(payload)?.queued === true
          : [payload.head, payload.ciWaitHead].some(
              (sha) => typeof sha === "string" && facts.shas.has(sha),
            ) ||
            (item !== null && facts.branches.has(worktreeBranch(item))) ||
            (bound !== null &&
              repositoryIdOf(bound).toLowerCase() === moved?.repository.toLowerCase());
      if (matches && !(item && (yield* waitsForRateLimit(q, item.id, now))))
        yield* nudgeJobRunAtSteps(q, job.id, now);
    }
    const woken: number[] = [];
    for (const waiting of hasFacts ? yield* ciWaitingJobsSteps(q) : []) {
      const item = waiting.itemId ? yield* getWorkItemSteps(q, waiting.itemId) : null;
      if (
        (waiting.head !== null && facts.shas.has(waiting.head)) ||
        (item !== null && facts.branches.has(worktreeBranch(item)))
      ) {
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

function mainMove(event: string, body: unknown): QueueConflictSweep | null {
  const record = payloadRecord(body);
  const repository = payloadRecord(record.repository);
  const name = repository.full_name;
  const main = repository.default_branch;
  if (typeof name !== "string" || typeof main !== "string") return null;
  if (event === "push" && record.ref === `refs/heads/${main}` && record.deleted !== true)
    return { repository: name, main: typeof record.after === "string" ? record.after : null };
  const pull = payloadRecord(record.pull_request);
  if (
    event === "pull_request" &&
    record.action === "closed" &&
    pull.merged === true &&
    payloadRecord(pull.base).ref === main
  )
    return {
      repository: name,
      main: typeof pull.merge_commit_sha === "string" ? pull.merge_commit_sha : null,
    };
  return null;
}

const WAKE_CHECK_RUN = new Set(["failure", "timed_out", "action_required"]);

function deliveryFacts(event: string, body: unknown): { shas: Set<string>; branches: Set<string> } {
  const record = payloadRecord(body);
  const field = (value: unknown, ...keys: string[]): unknown =>
    keys.reduce((current, key) => payloadRecord(current)[key], value);
  const shas: unknown[] = [];
  const branches: unknown[] = [];
  if (
    ((event === "check_suite" || event === "check_run") && record.action !== "completed") ||
    (event === "check_run" &&
      !WAKE_CHECK_RUN.has(String(field(record, "check_run", "conclusion")))) ||
    (event === "status" && record.state === "pending")
  )
    return { shas: new Set(), branches: new Set() };
  if (event === "check_suite") {
    shas.push(field(record, "check_suite", "head_sha"));
    branches.push(field(record, "check_suite", "head_branch"));
  } else if (event === "check_run") {
    shas.push(field(record, "check_run", "head_sha"));
    branches.push(field(record, "check_run", "check_suite", "head_branch"));
  } else if (event === "status") {
    shas.push(record.sha);
    if (Array.isArray(record.branches))
      branches.push(...record.branches.map((branch) => field(branch, "name")));
  } else if (
    event === "pull_request" ||
    event === "pull_request_review" ||
    event === "pull_request_review_comment"
  ) {
    shas.push(field(record, "pull_request", "head", "sha"));
    branches.push(field(record, "pull_request", "head", "ref"));
  }
  const strings = (values: unknown[]) =>
    new Set(values.filter((value): value is string => typeof value === "string"));
  return { shas: strings(shas), branches: strings(branches) };
}

function* waitsForRateLimit(q: Q, itemId: string, now: number) {
  const wait = (yield* mergeWaitsSteps(q, [itemId])).get(itemId);
  return wait?.reason === "rate_limit" && wait.lookAt !== null && now < wait.lookAt;
}

async function deliveryTrust(store: Db, event: string, body: unknown, filter: PullCommentFilter) {
  const payload = payloadRecord(body);
  const repository = payloadRecord(payload.repository);
  const owner = payloadRecord(repository.owner).login;
  const repo = repository.name;
  const user = payloadRecord(
    event === "pull_request_review" ? payload.review : payload.comment,
  ).user;
  const pullNumber = payloadRecord(payload.issue).number;
  const branch = payloadRecord(payloadRecord(payload.pull_request).head).ref;
  if (typeof owner !== "string" || typeof repo !== "string" || user === undefined) return null;
  const item = await store.run(function* (q) {
    if (event === "issue_comment")
      return typeof pullNumber === "number"
        ? yield* itemForPullSteps(q, owner, repo, pullNumber)
        : null;
    if (event !== "pull_request_review" && event !== "pull_request_review_comment") return null;
    return typeof branch === "string" ? yield* itemForBranchSteps(q, owner, repo, branch) : null;
  });
  if (item === null) return null;
  return prepareFeedbackTrust(`${owner}/${repo}`, [user], filter, () =>
    store.run((q) => itemWorkspaceGitHubMembersSteps(q, item.id)),
  );
}

function payloadRecord(payload: unknown): Record<string, unknown> {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return {};
  return { ...(payload as Record<string, unknown>) };
}

type VerifiedMerge = {
  itemId: string;
  head: string;
  summary: string;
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
    ...report
  }: Omit<VerifiedMerge, "summary"> & ReviewReport & { expected: VerificationOwner },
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
      yield* reportReviewSteps(q, report);
    }
    return false;
  }
  if (current.state === "verifying")
    yield* applyWorkItemEventSteps(q, current.id, "closeout_accepted");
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
    rulecheckParagraph?: string;
    now: number;
    reverifyJobId?: number;
  } & ReviewReport,
): Promise<number | null> {
  const accepted = await store.transaction(function* (q) {
    if (!(yield* applyCloseoutAcceptanceSteps(q, input))) return null;
    yield* markCloseoutAcceptedSteps(q, input.itemId, input.head);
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
  input: { checks: string; now: number },
): Promise<boolean> {
  // Invariant: The read and the ask stay in one synchronous pass on SQLite, as before.
  return await store.transaction(function* (q) {
    const item = yield* getWorkItemSteps(q, itemId);
    if (!item || item.cancelRequested || item.state !== "merge_queue") return false;
    const hours = Math.round(MERGE_CI_ASK_AFTER_MS / (60 * 60_000));
    yield* askSteps(
      q,
      { itemId, runId: item.currentRunId, sessionId: item.sessionId, version: item.version },
      "time-limit",
      [
        input.checks.startsWith(PULL_RUN_MISSING)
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

function reviewedRepository(body: unknown): string | undefined {
  const repository = (body as { repository?: { owner?: { login?: unknown }; name?: unknown } })
    ?.repository;
  const owner = repository?.owner?.login;
  const name = repository?.name;
  return typeof owner === "string" && typeof name === "string" ? `${owner}/${name}` : undefined;
}
