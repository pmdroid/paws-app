import type { ChangeState, HostCheck, Known, ReadyToMerge } from "../plugins";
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
  | Readonly<{ outcome: "pending"; message: string; waitingFor: readonly string[] }>
  | Readonly<{ outcome: "ci_failed"; message: string; failed: readonly HostCheck[] }>
  | Readonly<{ outcome: "blocked"; why: MergeBlockedBy; message: string }>;

function unreadPart(state: ChangeState): string | null {
  const parts: Record<string, Known<unknown>> = {
    "GitHub CI and review threads": state.checks,
    "its workflow runs": state.missingRuns,
    "the checks of its base branch": state.baseChecks,
    "its review threads": state.openThreads,
    "the rules of its base branch": state.rules,
    "its reviews": state.review,
    "whether its branch is behind": state.behindBase,
  };
  return Object.entries(parts).find(([, part]) => !part.known)?.[0] ?? null;
}

/* Invariant: This is the only place in Paws that makes a `ReadyToMerge`. Whatever isn't known stops the merge. */
export function decideMerge<Way extends "merge" | "queue">({
  way,
  state,
  publishedAt,
  now,
}: MergeQuestion<Way>): MergeDecision<Way> {
  const { change, checks, missingRuns, review, merges, behindBase, rules } = state;
  const blocked = (why: MergeBlockedBy, message: string) =>
    ({ outcome: "blocked", why, message }) as const;
  if (change.draft) return blocked("draft", "Pull request is still a draft.");
  if (change.state !== "open") return blocked("closed", "pull request is no longer open");
  const unread = unreadPart(state);
  if (
    unread !== null ||
    !checks.known ||
    !missingRuns.known ||
    !review.known ||
    !behindBase.known ||
    !rules.known
  )
    return blocked("unreadable", `could not read ${unread}`);

  const ci = readinessOf({ state, publishedAt, now });
  if (ci.outcome === "ci_failed") {
    const failed = new Set(ci.failedChecks?.map((check) => check.name));
    return {
      outcome: "ci_failed",
      message: ci.message,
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
      message: ci.message,
      waitingFor: [
        ...new Set([
          ...rules.value.requiredChecks.filter((name) => !green.has(name)),
          ...missingRuns.value,
        ]),
      ],
    };
  }
  if (ci.outcome !== "ready") return blocked("unreadable", ci.message);
  if (review.value === "required")
    return blocked("review", "Waiting for an approving review on the pull request.");
  if (review.value === "changes_requested")
    return blocked("review", "Changes were requested on the pull request.");
  if (!merges.known)
    return {
      outcome: "pending",
      message: "Waiting for GitHub to say whether the pull request merges.",
      waitingFor: [],
    };
  if (merges.value === "conflict")
    return blocked("conflict", "GitHub reports the pull request conflicts");
  if (way === "merge" && rules.value.queue)
    return blocked("queue_required", "Changes must be made through the merge queue.");
  if (way === "merge" && rules.value.upToDate && behindBase.value)
    return blocked("behind", "GitHub refused the merge: the branch is behind main");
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
