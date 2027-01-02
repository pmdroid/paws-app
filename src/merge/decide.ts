import type { ChangeState, HostCheck, Readiness, ReadyToMerge } from "../plugins";
import { readinessOf } from "./readiness";

export type MergeQuestion<Way extends "merge" | "queue"> = Readonly<{
  way: Way;
  state: ChangeState;
  publishedAt: number | null;
  now: number;
}>;

/* Why: `why` decides what Paws does next, as it does for a merge that the host refuses. */
export type MergeBlockedBy =
  | "draft"
  | "closed"
  | "unreadable"
  | "review"
  | "conflict"
  | "queue_required"
  | "behind";

export type MergeDecision<Way extends "merge" | "queue"> =
  | Readonly<{ outcome: "ready"; ready: ReadyToMerge<Way> }>
  | Readonly<{ outcome: "pending"; ci: Readiness; waitingFor: readonly string[] }>
  | Readonly<{ outcome: "ci_failed"; ci: Readiness; failed: readonly HostCheck[] }>
  | Readonly<{
      outcome: "blocked";
      why: MergeBlockedBy;
      changesRequested?: true;
      /* Invariant: Which part the code host didn't show, with `unreadable`. */
      unread?: UnreadPart;
    }>;

const PARTS = [
  "checks",
  "missingRuns",
  "baseChecks",
  "openThreads",
  "rules",
  "review",
  "behindBase",
] as const;
export type UnreadPart = (typeof PARTS)[number];

/* Invariant: This is the only place in Paws that makes a `ReadyToMerge`. Whatever isn't known stops the merge. */
export function decideMerge<Way extends "merge" | "queue">({
  way,
  state,
  publishedAt,
  now,
}: MergeQuestion<Way>): MergeDecision<Way> {
  const { change, checks, missingRuns, review, merges, behindBase, rules } = state;
  const blocked = (why: MergeBlockedBy) => ({ outcome: "blocked", why }) as const;
  if (change.draft) return blocked("draft");
  if (change.state !== "open") return blocked("closed");
  const unread = PARTS.find((part) => !state[part].known);
  if (
    unread ||
    !checks.known ||
    !missingRuns.known ||
    !review.known ||
    !behindBase.known ||
    !rules.known
  )
    return { ...blocked("unreadable"), ...(unread ? { unread } : {}) };

  const ci = readinessOf({ state, publishedAt, now });
  if (ci.outcome === "ci_failed") {
    const failed = new Set(ci.failedChecks?.map((check) => check.name));
    return {
      outcome: "ci_failed",
      ci,
      failed: checks.value.filter((check) => failed.has(check.name)),
    };
  }
  if (ci.outcome === "pending") {
    const green = new Set(
      checks.value
        .filter((check) => check.state === "passed" || check.state === "skipped")
        .map((check) => check.name),
    );
    return {
      outcome: "pending",
      ci,
      waitingFor: [
        ...new Set([
          ...rules.value.requiredChecks.filter((name) => !green.has(name)),
          ...missingRuns.value,
        ]),
      ],
    };
  }
  if (ci.outcome !== "ready") return blocked("unreadable");
  if (review.value === "required") return blocked("review");
  if (review.value === "changes_requested") return { ...blocked("review"), changesRequested: true };
  if (!merges.known)
    return { outcome: "pending", ci: { outcome: "pending", unshown: "merges" }, waitingFor: [] };
  if (merges.value === "conflict") return blocked("conflict");
  if (way === "merge" && rules.value.queue) return blocked("queue_required");
  if (way === "merge" && rules.value.upToDate && behindBase.value) return blocked("behind");
  return {
    outcome: "ready",
    ready: {
      way,
      change: change.ref,
      head: change.head.commit,
      base: change.base.commit,
    } as ReadyToMerge<Way>,
  };
}
