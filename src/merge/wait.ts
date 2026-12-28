export { wakeMergesBehind } from "../db";
import { enqueueWorkspaceWebhookSteps, parkLeasedJobSteps, type Db, type Job } from "../db";
import type { WaitingCiCheck } from "./readiness";

const MERGE_RETRY_POLL_MS = 10_000;
const MERGE_OUTCOME_MAX_POLL_MS = 5 * 60_000;
export const MERGE_BACKSTOP_POLL_MS = 15 * 60_000;
export const MERGE_CI_WAIT_MS = 2_690_000;
export const MERGE_CI_ASK_AFTER_MS = 6 * 60 * 60_000;
export const GITHUB_QUEUE_WAIT_MS = 24 * 60 * 60 * 1000;
export const GITHUB_REVIEW_POLL_MS = 15 * 60_000;
export const GITHUB_REVIEW_ASK_AFTER_MS = 24 * 60 * 60_000;
export const UNREADABLE_REVIEW = "Could not read the pull request's reviews.";
export type GitHubQueueWatch = {
  queued: boolean;
  position?: number | null;
  state?: string;
  line?: string;
  reviewSince?: number;
  reviewAsked?: boolean;
};

export type CiWaitVerification = {
  base: string;
  head: string;
  summary: string;
};
export type MergeWaitReason =
  | "ahead"
  | "ci"
  | "review"
  | "branch_update"
  | "dependencies"
  | "merge_outcome"
  | "policy";
export type MergeWait = {
  message: string;
  base?: string;
  head?: string;
  summary?: string;
  checks?: WaitingCiCheck[];
  queued?: boolean;
  reason: MergeWaitReason;
  githubQueue?: GitHubQueueWatch;
  reread?: boolean;
  ask?: true;
  recheckAt?: number;
  debounceUntil?: number;
  manualReview?: { pullNumber: number; url: string | null; head: string };
};

export async function parkMerge(
  store: Db,
  job: Job,
  now: number,
  wait: Partial<MergeWait> = {},
): Promise<"parked" | "expired" | "ask" | "lost"> {
  const payload = payloadRecord(job.payload);
  if (wait.debounceUntil !== undefined)
    return park(store, job, wait.debounceUntil, payload, now, true);
  payload.ciWaitReread = wait.reread;
  if (wait.reread || wait.githubQueue?.queued) delete payload.ciWaitReadHead;
  delete payload.mergeFailure;
  delete payload.ciWaitChecks;
  if (wait.reason)
    payload.mergeWait = {
      reason: wait.reason,
      ...(wait.message ? { message: wait.message } : {}),
      ...(wait.manualReview ? { manualReview: wait.manualReview } : {}),
      at: now,
    };
  if (wait.reason === "merge_outcome") {
    const previous = payload.mergeOutcomeRetries;
    const retries =
      typeof previous === "number" && Number.isFinite(previous)
        ? Math.min(Math.max(previous, 0), 5)
        : 0;
    const delayMs = Math.min(MERGE_RETRY_POLL_MS * 2 ** retries, MERGE_OUTCOME_MAX_POLL_MS);
    payload.mergeOutcomeRetries = retries + 1;
    return park(store, job, now + delayMs, payload, now);
  }
  delete payload.mergeOutcomeRetries;
  if (wait.ask) return "ask";
  if (wait.reason === "review" && wait.githubQueue?.reviewSince !== undefined) {
    delete payload.ciWaitDeadline;
    delete payload.ciWaitStartedAt;
    return park(
      store,
      job,
      now + GITHUB_REVIEW_POLL_MS,
      { ...payload, githubQueue: wait.githubQueue },
      now,
    );
  }
  if (wait.queued) {
    delete payload.ciWaitDeadline;
    if (wait.githubQueue !== undefined) payload.githubQueue = wait.githubQueue;
    const review =
      wait.reason === "review" && wait.manualReview?.head === wait.head
        ? wait.manualReview
        : undefined;
    if (review && typeof payload.itemId === "string") {
      const itemId = payload.itemId;
      const runAt = now + MERGE_BACKSTOP_POLL_MS;
      payload.ciWaitNextReadAt = runAt;
      /* Invariant: An expired merge job must not announce a PR. Store the receipt and event
       * together.
       */
      return store.transaction(function* (q) {
        const parked = yield* parkLeasedJobSteps(q, job, { runAt, payload, attempts: 0, now });
        if (!parked) return "lost";
        yield* enqueueWorkspaceWebhookSteps(q, {
          type: "pull_request.ready",
          itemId,
          ...review,
          now,
        });
        return "parked";
      });
    }
    return park(store, job, now + MERGE_BACKSTOP_POLL_MS, payload, now);
  }
  const head = wait.head;
  const saved = payload.ciWaitDeadline;
  const sameHead = head === undefined || payload.ciWaitHead === head;
  const resumed = sameHead && typeof saved === "number" && Number.isFinite(saved);
  const deadline = resumed
    ? saved
    : now + (wait.githubQueue ? GITHUB_QUEUE_WAIT_MS : MERGE_CI_WAIT_MS);
  let started: number | undefined;
  let dueAt = deadline;
  if (wait.githubQueue) {
    if (sameHead && now >= deadline) return "expired";
  } else {
    const savedStart = payload.ciWaitStartedAt;
    started =
      resumed && typeof savedStart === "number" && Number.isFinite(savedStart)
        ? savedStart
        : resumed
          ? deadline - MERGE_CI_WAIT_MS
          : now;
    dueAt = started + MERGE_CI_ASK_AFTER_MS;
    if (now >= dueAt) return "ask";
  }
  return park(
    store,
    job,
    Math.min(
      now + (wait.reread ? MERGE_RETRY_POLL_MS : MERGE_BACKSTOP_POLL_MS),
      dueAt,
      wait.recheckAt ?? Infinity,
    ),
    {
      ...payload,
      ciWaitDeadline: deadline,
      ...(started === undefined ? {} : { ciWaitStartedAt: started }),
      ...(wait.base === undefined ? {} : { ciWaitBase: wait.base }),
      ...(wait.head === undefined ? {} : { ciWaitHead: wait.head }),
      ...(wait.summary === undefined ? {} : { ciWaitSummary: wait.summary }),
      ...(wait.reason === "ci" && wait.checks
        ? {
            ciWaitChecks: wait.checks
              .toSorted(
                (a, b) => Number(b.required) - Number(a.required) || a.name.localeCompare(b.name),
              )
              .slice(0, 60)
              .map(({ name, state, required, url, startedAt, completedAt }) => ({
                name,
                state,
                required,
                url,
                startedAt,
                completedAt,
              })),
          }
        : {}),
      ...(wait.githubQueue === undefined ? {} : { githubQueue: wait.githubQueue }),
    },
    now,
  );
}

async function park(
  store: Db,
  job: Job,
  runAt: number,
  payload: Record<string, unknown>,
  now: number,
  debounced = false,
): Promise<"parked" | "lost"> {
  if (!debounced) payload.ciWaitNextReadAt = runAt;
  const parked = await store.run((q) =>
    parkLeasedJobSteps(q, job, { runAt, payload, attempts: 0, now }),
  );
  return parked ? "parked" : "lost";
}

export function ciWaitVerification(payload: unknown): CiWaitVerification | undefined {
  const record = payloadRecord(payload);
  const base = record.ciWaitBase;
  const head = record.ciWaitHead;
  const summary = record.ciWaitSummary;
  if (typeof base !== "string" || base.length === 0) return undefined;
  if (typeof head !== "string" || head.length === 0) return undefined;
  if (typeof summary !== "string") return undefined;
  return { base, head, summary };
}

export function githubQueueWatch(payload: unknown): GitHubQueueWatch | undefined {
  const value = payloadRecord(payload).githubQueue;
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  return {
    queued: record.queued === true,
    ...(typeof record.position === "number" || record.position === null
      ? { position: record.position as number | null }
      : {}),
    ...(typeof record.state === "string" ? { state: record.state } : {}),
    ...(typeof record.line === "string" ? { line: record.line } : {}),
    ...(typeof record.reviewSince === "number" ? { reviewSince: record.reviewSince } : {}),
    ...(record.reviewAsked === true ? { reviewAsked: true } : {}),
  };
}

function payloadRecord(payload: unknown): Record<string, unknown> {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return {};
  return { ...(payload as Record<string, unknown>) };
}
