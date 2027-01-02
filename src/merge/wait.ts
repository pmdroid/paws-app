export { wakeMergesBehind } from "../db";
import { checkCounts, MERGE_WAITS, type MergeReason, type MergeWaitFact } from "../core";
import {
  emitJobReady,
  getWorkItemSteps,
  recordSessionActivitySteps,
  recordMergeWaitMarkSteps,
  isJobCurrentSteps,
  mergeClockSteps,
  saveMergeWaitSteps,
  enqueueWorkspaceWebhookSteps,
  parkLeasedJobSteps,
  type Db,
  type Q,
  type WaitRecord,
  type WorkItemRecord,
  type Steps,
  type Job,
} from "../db";

import { flowHoldSteps, type HeldStep } from "../issue-flows";
import type { ReviewAsks } from "./ask-words";
import type { UnreadPart } from "./decide";
import type { Readiness, WaitingCiCheck } from "./readiness";

const MISSING_CI_NOTE_MS = 30 * 60_000;
const MERGE_RETRY_POLL_MS = 10_000;
const MERGE_OUTCOME_MAX_POLL_MS = 5 * 60_000;
export const MERGE_BACKSTOP_POLL_MS = 15 * 60_000;
export const MERGE_CI_ASK_AFTER_MS = MERGE_WAITS.ci.deadlineAfter!;
export const GITHUB_QUEUE_WAIT_MS = MERGE_WAITS.github_queue.deadlineAfter!;

/* Why: Soon at first, and then rarely, while the code host doesn't show what became of something. */
export const retryDelay = (tries: number) =>
  Math.min(MERGE_RETRY_POLL_MS * 2 ** Math.min(tries, 5), MERGE_OUTCOME_MAX_POLL_MS);

export type GitHubQueueWatch = {
  queued: boolean;
  position?: number | null;
  state?: string;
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
  | "leaving_queue"
  | "policy"
  | "flow";
/* Invariant: What the workflow of the issue was asked: may this step run for exactly this commit. */
export type FlowGate = Readonly<{ at: HeldStep; head: string }>;
export type MergeWait = {
  /* Invariant: Only for what Paws alone can word, such as a policy that doesn't load. The step words everything else. */
  line?: string;
  fact?: MergeWaitFact;
  /* Invariant: What a question about this wait names. */
  ci?: Readiness;
  asks?: ReviewAsks;
  unread?: UnreadPart | "queue" | "main";
  checkPending?: true;
  base?: string;
  head?: string;
  summary?: string;
  checks?: WaitingCiCheck[];
  missingChecks?: string[];
  noChecks?: true;
  waitReason?: MergeReason;
  githubReview?: { link: string; said?: string };
  queued?: boolean;
  reason: MergeWaitReason;
  githubQueue?: GitHubQueueWatch;
  reread?: boolean;
  ask?: true;
  recheckAt?: number;
  debounceUntil?: number;
  flow?: FlowGate;
  manualReview?: { pullNumber: number; url: string | null; head: string };
};

export async function parkMerge(
  store: Db,
  job: Job,
  now: number,
  wait: Partial<MergeWait> = {},
  actions?: {
    blockers: (q: Q, id: string) => Steps<{ line: string; stopped: string[] } | null>;
    deadline: (q: Q, item: WorkItemRecord, wait: WaitRecord, now: number) => Steps<void>;
  },
): Promise<"parked" | "expired" | "ask" | "lost"> {
  const payload = payloadRecord(job.payload);
  if (wait.debounceUntil !== undefined)
    return (await store.run((q) =>
      parkLeasedJobSteps(q, job, { runAt: wait.debounceUntil!, payload, attempts: 0, now }),
    ))
      ? "parked"
      : "lost";
  payload.ciWaitReread = wait.reread;
  if (wait.reread || wait.githubQueue?.queued) delete payload.ciWaitReadHead;
  delete payload.mergeFailure;
  delete payload.ciWaitChecks;
  const itemId = payload.itemId;
  if (typeof itemId !== "string") return "lost";
  const requested =
    wait.waitReason ??
    (wait.githubQueue?.queued
      ? "github_queue"
      : wait.reason === "review" && wait.githubQueue
        ? "github_review"
        : (wait.reason ?? "ci"));
  if (wait.githubQueue) payload.githubQueue = wait.githubQueue;
  else delete payload.githubQueue;
  if (wait.base !== undefined) payload.ciWaitBase = wait.base;
  if (wait.head !== undefined) payload.ciWaitHead = wait.head;
  if (wait.summary !== undefined) payload.ciWaitSummary = wait.summary;
  if (requested === "ci" && wait.checks)
    payload.ciWaitChecks = wait.checks
      .toSorted((a, b) => Number(b.required) - Number(a.required) || a.name.localeCompare(b.name))
      .slice(0, 60)
      .map(({ name, state, required, url, startedAt, completedAt }) => ({
        name,
        state,
        required,
        url,
        startedAt,
        completedAt,
      }));
  const fact = wait.fact ?? (requested === "ci" ? ciFact(wait, payload.ciWaitChecks) : undefined);
  let delay = wait.reread ? MERGE_RETRY_POLL_MS : MERGE_BACKSTOP_POLL_MS;
  if (requested === "merge_outcome" || requested === "leaving_queue") {
    const retries =
      typeof payload.mergeOutcomeRetries === "number"
        ? Math.max(0, payload.mergeOutcomeRetries)
        : 0;
    delay = retryDelay(retries);
    payload.mergeOutcomeRetries = retries + 1;
  } else delete payload.mergeOutcomeRetries;
  let letGo = false;
  const parked = await store.transaction(function* (q) {
    const item = yield* getWorkItemSteps(q, itemId, true);
    if (!item || item.cancelRequested || !(yield* isJobCurrentSteps(q, job, now))) return "lost";
    const dependencies =
      requested === "dependencies" && actions ? yield* actions.blockers(q, itemId) : null;
    const reason = dependencies?.stopped.length ? "stopped_dependency" : requested;
    const since = yield* mergeClockSteps(q, itemId, reason, wait.head, now);
    if (wait.ask || (reason === "ci" && now >= since + MERGE_CI_ASK_AFTER_MS)) return "ask";
    if (reason === "github_queue" && now >= since + GITHUB_QUEUE_WAIT_MS) return "expired";
    const duration = MERGE_WAITS[reason].deadlineAfter;
    const missing = reason === "ci" && wait.missingChecks?.length ? wait.missingChecks : null;
    /* Why: The answer may have come after the last look and before this job waits, and then nobody else wakes it. */
    const { flow } = wait;
    const hold = flow ? yield* flowHoldSteps(q, itemId, flow.at, flow.head) : null;
    letGo = flow !== undefined && hold === null;
    const runAt = Math.min(
      letGo ? now : Infinity,
      missing && since + MISSING_CI_NOTE_MS > now ? since + MISSING_CI_NOTE_MS : Infinity,
      now + delay,
      wait.recheckAt ?? Infinity,
      duration !== null && since + duration > now ? since + duration : Infinity,
    );
    payload.ciWaitNextReadAt = runAt;
    if (!(yield* parkLeasedJobSteps(q, job, { runAt, payload, attempts: 0, now }))) return "lost";
    const review = wait.manualReview;
    const record = yield* saveMergeWaitSteps(
      q,
      itemId,
      reason,
      dependencies?.line ?? hold?.message ?? wait.line ?? MERGE_WAITS[reason].line,
      now,
      runAt,
      {
        head: wait.head,
        fact,
        manualReview: review,
        blockers: dependencies?.stopped,
        ...wait.githubReview,
        missingChecks: wait.missingChecks,
        ...(wait.asks ? { asks: wait.asks } : {}),
      },
      since,
    );
    if (reason === "github_review" && wait.head)
      yield* recordMergeWaitMarkSteps(q, {
        itemId,
        head: wait.head,
        kind: "review_started",
        at: record.since,
      });
    if (actions) yield* actions.deadline(q, item, record, now);
    if (missing && now >= since + MISSING_CI_NOTE_MS)
      yield* recordSessionActivitySteps(q, {
        itemId,
        sessionId: item.sessionId,
        kind: "thought",
        now,
        sourceKey: "missing-ci:" + itemId + ":" + record.detail.firstStartedAt,
        body:
          "After 30 minutes, GitHub still has no result for " +
          missing.join(", ") +
          ". The workflow or app responsible may be missing.",
      });
    if (reason === "review" && review && review.head === wait.head)
      yield* enqueueWorkspaceWebhookSteps(q, {
        type: "pull_request.ready",
        itemId,
        ...review,
        now,
      });
    return "parked";
  });
  if (letGo) emitJobReady(store);
  return parked;
}

function ciFact(wait: Partial<MergeWait>, listed: unknown): MergeWaitFact | undefined {
  if (wait.noChecks) return { code: "no_checks" };
  const counts = Array.isArray(listed) ? checkCounts(listed as WaitingCiCheck[]) : null;
  return counts?.total ? { code: "checks", ...counts } : undefined;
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
  };
}

function payloadRecord(payload: unknown): Record<string, unknown> {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return {};
  return { ...(payload as Record<string, unknown>) };
}
