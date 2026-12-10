import {
  pullRequestReadyQueuedSteps,
  sessionHasFinalResponseSteps,
  sessionPullRequestOpenSteps,
  type Q,
  type Steps,
} from "../db";
import type { LinearSessionDetail } from "../config";

/**
 * Responses that may follow the PR response: the final merged, closed or stopped line, a
 * comment-only GitHub review's threads, posted once per review id, what a person decided on
 * the risk approval, the record of a question answered in Paws, and the merge queue's review
 * wait, once per generation, head and reason (`merge-review:`), and the wait behind another item
 * after a conflict, once per generation and blocker (`merge-hold:`), and the status line of a
 * re-check, Closeout or merge lane wait, every 25 minutes and at most 8 per head (`status:`). The PR response of a later
 * generation, once per generation, completes the session a person's message reopened. A response
 * keeps the session complete, so none reopens it.
 */
export const AFTER_PULL_REQUEST_RESPONSE =
  /^(pull-request-ready:|merged:|closed:|command:stop:|pull-review:|risk-approval:|paws-answer:|merge-review:|merge-hold:|reply:|status:)/;

/**
 * Thoughts that may follow the PR response: a change request on the risk approval, from the
 * Risk card or a Linear reply, and a review or comments on the pull request that sent the item
 * back to the agent (`pull-feedback:`) or just arrived (`linear-feedback-seen:`), and a conflict with main that sent it back to rebase
 * (`merge-conflict:`). Each wakes the session, so a person sees the agent work. The
 * acknowledgement of a person's message in the session (`turn:ack:`, and the `fresh-budget:` line
 * of the turn it starts) answers them, so it passes too.
 */
export const AFTER_PULL_REQUEST_THOUGHT =
  /^(pull-request-opened:|risk-approval:|link-ask-reply:|pull-feedback:|linear-feedback-seen:|merge-conflict:|turn:ack:|fresh-budget:)/;

const QUIET_THOUGHT = /^(turn:ack:|understood:|fresh-budget:|link-ask-reply:)|:wait:|:keep:/;
export const CLOSEOUT_KEEPALIVE_PREFIX = "closeout-keepalive:";

export function activityDetail(kind: string, idempotencyKey: string): LinearSessionDetail {
  if (kind === "elicitation" || kind === "error" || kind === "response") return "quiet";
  if (kind !== "thought") return "standard";
  if (idempotencyKey.startsWith(CLOSEOUT_KEEPALIVE_PREFIX)) return "standard";
  if (QUIET_THOUGHT.test(idempotencyKey)) return "quiet";
  return idempotencyKey.startsWith("update:") ? "detailed" : "standard";
}

const DETAIL_ORDER: readonly LinearSessionDetail[] = ["quiet", "standard", "detailed"];

export function activityPosts(
  level: LinearSessionDetail,
  kind: string,
  idempotencyKey: string,
): boolean {
  return DETAIL_ORDER.indexOf(activityDetail(kind, idempotencyKey)) <= DETAIL_ORDER.indexOf(level);
}

export function* hasPublishedPullRequestSteps(
  q: Q,
  sessionId: string,
  generation: number,
): Steps<boolean> {
  return (
    (yield* pullRequestReadyQueuedSteps(q, sessionId, generation)) ||
    (yield* sessionPullRequestOpenSteps(q, sessionId, generation))
  );
}

export function* canReportProgressSteps(
  q: Q,
  sessionId: string,
  generation: number,
  rowId?: number,
  closeoutKeepalive = false,
): Steps<boolean> {
  const open = yield* sessionPullRequestOpenSteps(q, sessionId, generation, rowId);
  if (open) return closeoutKeepalive;
  return !(yield* sessionHasFinalResponseSteps(q, sessionId, generation, rowId));
}
