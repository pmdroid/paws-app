import { pullRequestOpenPostedSteps, sessionPostedSteps, type Q, type Steps } from "../db";
import type { LinearSessionDetail } from "../config";

export const AFTER_PULL_REQUEST_RESPONSE =
  /^(pull-request-ready:|merged:|closed:|command:stop:|pull-review:|risk-approval:|paws-answer:|merge-review:|merge-hold:|reply:)/;

const QUIET_THOUGHT = /^(turn:ack:|understood:|fresh-budget:|link-ask-reply:)|:wait:|:keep:/;
export const CLOSEOUT_KEEPALIVE_PREFIX = "closeout-keepalive:";

export function activityDetail(kind: string, idempotencyKey: string): LinearSessionDetail {
  if (kind === "elicitation" || kind === "error" || kind === "response") return "quiet";
  if (kind !== "thought") return "standard";
  if (idempotencyKey.startsWith(CLOSEOUT_KEEPALIVE_PREFIX)) return "standard";
  if (QUIET_THOUGHT.test(idempotencyKey)) return "quiet";
  return idempotencyKey.startsWith("update:") ? "detailed" : "standard";
}

export function* canReportProgressSteps(q: Q, sessionId: string): Steps<boolean> {
  return !(yield* (
    sessionPostedSteps(q, sessionId, ["pull-request-ready:", "merged:", "closed:"]) ||
      (yield* pullRequestOpenPostedSteps(q, sessionId))
  ));
}
