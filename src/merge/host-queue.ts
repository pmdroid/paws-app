import type { ChangeState, HostMergeQueue, QueueEntry } from "../plugins";
import { decideMerge } from "./decide";
import { MERGES_UNKNOWN_RECHECK_MS, readState, withLogs } from "./host";
import type { FailedCheck, Readiness, WaitingCiCheck } from "./readiness";
import type { StateLane } from "./result";

export type QueueCache = {
  get(branch: string): boolean | undefined;
  set(branch: string, found: boolean): void;
};

export type QueueMergeResult =
  | { outcome: "merged"; sha: string }
  | { outcome: "no_queue" | "review" | "conflict"; message: string }
  | {
      outcome: "checks_pending";
      message: string;
      checks?: WaitingCiCheck[];
      missingChecks?: string[];
      recheckAt?: number;
      ask?: true;
    }
  | { outcome: "queued"; position: number | null }
  | { outcome: "ci_failed"; message: string; failedChecks: FailedCheck[]; readiness: Readiness }
  | { outcome: "removed"; removal: Extract<QueueEntry, { state: "removed" }> }
  | { outcome: "closed" | "unreadable" | "blocked" | "sha_moved"; message: string };

const CANCELLED = { outcome: "blocked", message: "merge cancelled" } as const;
const UNREAD = {
  outcome: "unreadable",
  message: "Could not read the GitHub merge queue.",
} as const;

function settled(entry: QueueEntry): QueueMergeResult | null {
  if (entry.state === "merged") return { outcome: "merged", sha: entry.commit };
  if (entry.state === "closed")
    return { outcome: "closed", message: "The pull request was closed on GitHub." };
  if (entry.state === "queued") return { outcome: "queued", position: entry.position };
  return null;
}

export async function mergeThroughHostQueue(
  lane: StateLane,
  head: string,
  /* Security: `queued` means that the pull request went into the queue and the code host didn't say that it is out. */
  options: { queued: boolean; cache?: QueueCache; beforeEnqueue(): Promise<AbortSignal> },
): Promise<QueueMergeResult> {
  if (await lane.isCancelled()) return CANCELLED;
  await lane.authorize?.();
  const { host, change } = lane;
  const queue = host.mergeQueue;
  if (queue) {
    const entry = await queue.read(change, { signal: lane.signal });
    if (!entry.known) return UNREAD;
    const done = settled(entry.value);
    if (done) return done;
    if (options.queued && entry.value.state === "removed")
      return { outcome: "removed", removal: entry.value };
  } else if (options.queued) return UNREAD;
  const read = await readState(lane, head);
  const { state, readiness } = read;
  if (readiness.outcome === "sha_moved")
    return { outcome: "sha_moved", message: "pull request head changed before it was queued" };
  if (state?.rules.known) {
    const { branch } = state.change.base;
    options.cache?.set(branch, state.rules.value.queue);
    if (!state.rules.value.queue)
      return {
        outcome: "no_queue",
        message: `${branch} in ${change.repository} has no GitHub merge queue.`,
      };
    if (!queue)
      return {
        outcome: "blocked",
        message: `${branch} in ${change.repository} merges only through a merge queue, and Paws can't use merge queues on this code host.`,
      };
  }
  if (readiness.outcome === "ci_failed") {
    const failed = await withLogs(lane, read);
    return {
      outcome: "ci_failed",
      message: failed.message,
      failedChecks: failed.failedChecks ?? [],
      readiness: failed,
    };
  }
  if (readiness.outcome === "pending") {
    const { message, checks, missingChecks, pullRunDueAt, recheckAt = pullRunDueAt } = readiness;
    return {
      outcome: "checks_pending",
      message,
      ...(checks ? { checks } : {}),
      ...(missingChecks ? { missingChecks } : {}),
      ...(recheckAt === undefined ? {} : { recheckAt }),
      ...(readiness.pullRunMissing ? { ask: true } : {}),
    };
  }
  if (readiness.outcome !== "ready" || !state || !queue)
    return {
      outcome: readiness.message.startsWith("could not read") ? "unreadable" : "blocked",
      message: readiness.message,
    };
  return enter(lane, state, queue, options.beforeEnqueue);
}

async function enter(
  lane: StateLane,
  state: ChangeState,
  queue: HostMergeQueue,
  beforeEnqueue: () => Promise<AbortSignal>,
): Promise<QueueMergeResult> {
  const publishedAt = (await lane.publishedAt?.(state.change.head.commit)) ?? null;
  const decision = decideMerge({ way: "queue", state, publishedAt, now: lane.now() });
  if (decision.outcome === "blocked") {
    const { why, message } = decision;
    if (why === "review" || why === "conflict" || why === "unreadable")
      return { outcome: why === "unreadable" ? "unreadable" : why, message };
    return { outcome: "blocked", message };
  }
  if (decision.outcome !== "ready")
    return {
      outcome: "checks_pending",
      message: decision.message,
      recheckAt: lane.now() + MERGES_UNKNOWN_RECHECK_MS,
    };
  if (await lane.isCancelled()) return CANCELLED;
  const call = await beforeEnqueue();
  if (await lane.isCancelled()) return CANCELLED;
  const signal = AbortSignal.any([lane.signal, call]);
  const entered = await queue.enter(decision.ready, { signal }).catch((error: unknown) => {
    if (lane.signal.aborted || !call.aborted) throw error;
    return { known: false, reason: "GitHub didn't answer in time." } as const;
  });
  if (!entered.known) {
    const message = entered.reason.replace(/^GitHub didn't show the merge queue: /, "");
    return { outcome: /refused to add/i.test(message) ? "blocked" : "unreadable", message };
  }
  return settled(entered.value) ?? UNREAD;
}

const ORDINALS = [
  "First",
  "Second",
  "Third",
  "Fourth",
  "Fifth",
  "Sixth",
  "Seventh",
  "Eighth",
  "Ninth",
  "Tenth",
];

export function githubQueueLine(repository: string, position: number | null): string {
  return position === null || position < 1
    ? `In the ${repository} GitHub merge queue.`
    : `${ORDINALS[position - 1] ?? `Number ${position}`} in the ${repository} GitHub merge queue.`;
}
