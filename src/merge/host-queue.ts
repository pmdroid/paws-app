import type { ChangeState, HostMergeQueue, QueueEntry, QueueRefused } from "../plugins";
import { ciWords, decisionWords } from "./ask-words";
import { decideMerge, type UnreadPart } from "./decide";
import { MERGES_UNKNOWN_RECHECK_MS, readState, withLogs } from "./host";
import type { FailedCheck, Readiness, WaitingCiCheck } from "./readiness";
import type { StateLane } from "./result";

export type QueueCache = {
  get(branch: string): boolean | undefined;
  set(branch: string, found: boolean): void;
};

export type QueueMergeResult =
  | { outcome: "merged"; sha: string }
  | { outcome: "no_queue" | "conflict" | "closed" }
  /* Invariant: `said` quotes the code host. Without it, Paws knew of the review before it asked. */
  | { outcome: "review"; said?: string; changesRequested?: true }
  | {
      outcome: "checks_pending";
      ci: Readiness;
      checks?: WaitingCiCheck[];
      missingChecks?: string[];
      noChecks?: true;
      recheckAt?: number;
      ask?: true;
    }
  | { outcome: "queued"; position: number | null }
  | { outcome: "ci_failed"; failedChecks: FailedCheck[]; readiness: Readiness }
  | { outcome: "removed"; removal: Extract<QueueEntry, { state: "removed" }> }
  | { outcome: "unreadable"; unread: UnreadPart | "queue" }
  | { outcome: "blocked" | "sha_moved"; message: string };

const CANCELLED = { outcome: "blocked", message: "merge cancelled" } as const;
const UNREAD = { outcome: "unreadable", unread: "queue" } as const;

function settled(entry: QueueEntry): QueueMergeResult | null {
  if (entry.state === "merged") return { outcome: "merged", sha: entry.commit };
  if (entry.state === "closed") return { outcome: "closed" };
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
    if (!state.rules.value.queue) return { outcome: "no_queue" };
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
      failedChecks: failed.failedChecks ?? [],
      readiness: failed,
    };
  }
  if (readiness.outcome === "pending") {
    const { checks, missingChecks, noChecks, pullRunDueAt } = readiness;
    const { recheckAt = pullRunDueAt } = readiness;
    return {
      outcome: "checks_pending",
      ci: readiness,
      ...(checks ? { checks } : {}),
      ...(missingChecks ? { missingChecks } : {}),
      ...(noChecks ? { noChecks } : {}),
      ...(recheckAt === undefined ? {} : { recheckAt }),
      ...(readiness.pullRunMissing ? { ask: true } : {}),
    };
  }
  if (readiness.outcome !== "ready" || !state || !queue)
    return readiness.outcome === "blocked" && readiness.why === "unreadable"
      ? { outcome: "unreadable", unread: "checks" }
      : { outcome: "blocked", message: ciWords(readiness) };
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
    const { why, changesRequested, unread = "checks" } = decision;
    if (why === "review")
      return { outcome: "review", ...(changesRequested ? { changesRequested } : {}) };
    if (why === "conflict") return { outcome: why };
    return why === "unreadable"
      ? { outcome: why, unread }
      : { outcome: "blocked", message: decisionWords(decision) };
  }
  if (decision.outcome !== "ready")
    return {
      outcome: "checks_pending",
      ci: decision.ci,
      recheckAt: lane.now() + MERGES_UNKNOWN_RECHECK_MS,
    };
  if (await lane.isCancelled()) return CANCELLED;
  const call = await beforeEnqueue();
  if (await lane.isCancelled()) return CANCELLED;
  const signal = AbortSignal.any([lane.signal, call]);
  const entered = await queue.enter(decision.ready, { signal }).catch((error: unknown) => {
    if (lane.signal.aborted || !call.aborted) throw error;
    return { known: false } as const;
  });
  if (!entered.known) return UNREAD;
  if (entered.value.state === "refused") return refused(entered.value);
  return settled(entered.value) ?? UNREAD;
}

function refused({ why, message, said }: QueueRefused): QueueMergeResult {
  return why === "review" ? { outcome: "review", said } : { outcome: "blocked", message };
}
