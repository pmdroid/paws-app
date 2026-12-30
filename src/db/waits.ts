/* Invariant: The waits that need a person's answer before the work can go on. One policy for the three places that tell a person about a wait: the `question.opened` and `question.answered` events when they are queued, the same events when they are delivered, and the Needs your input list. - `agent` and `clarification`: the agent or Paws asks the person a question. - `closeout-help`: Closeout recovery is spent and asks how to go on. - a `link` ask for review rounds: the review rounds are spent and the person decides. - a `link` ask for risk: the merge waits on a person approving a high-risk change. Other link asks (sign-in, bypass, screenshots and the like) and operational waits (runner, repository access, outages, GitHub sign-in) are not on it, so they send no notice. */
import { WAIT_QUESTION } from "../core";
export const ACTIONABLE_MERGE_REASONS = [
  "github_review",
  "review",
  "review_unreadable",
  "repository_config",
  "dependencies",
  "stopped_dependency",
  "merge_outcome",
].map((reason) => WAIT_QUESTION + reason);

export const ACTIONABLE_WAIT_KINDS = ["agent", "clarification", "closeout-help"] as const;

export const ROUNDS_WAIT_REASON = "link:rounds";

export const RISK_WAIT_REASON = "link:risk";

export const ACTIONABLE_LINK_REASONS = [ROUNDS_WAIT_REASON, RISK_WAIT_REASON] as const;

export type WaitShape = { kind: string; reason: string | null };

export const isActionableWait = (wait: WaitShape): boolean =>
  (ACTIONABLE_WAIT_KINDS as readonly string[]).includes(wait.kind) ||
  (wait.kind === "ci-help" &&
    wait.reason !== null &&
    ACTIONABLE_MERGE_REASONS.includes(wait.reason)) ||
  (wait.kind === "link" &&
    wait.reason !== null &&
    (ACTIONABLE_LINK_REASONS as readonly string[]).includes(wait.reason));
