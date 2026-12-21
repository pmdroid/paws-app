/**
 * The waits that need a person's answer before the work can go on. One policy for the three
 * places that tell a person about a wait: the `question.opened` and `question.answered` events
 * when they are queued, the same events when they are delivered, and the Needs your input list.
 *
 * - `agent` and `clarification`: the agent or Paws asks the person a question.
 * - `closeout-help`: Closeout recovery is spent and asks how to go on.
 * - a `link` ask for review rounds: the review rounds are spent and the person decides.
 * - a `link` ask for risk: the merge waits on a person approving a high-risk change.
 *
 * Other link asks (sign-in, bypass, screenshots and the like) and operational waits (runner,
 * repository access, outages, GitHub sign-in) are not on it, so they send no notice.
 */
export const ACTIONABLE_WAIT_KINDS = ["agent", "clarification", "closeout-help"] as const;

/** The reason a review-rounds link ask is stored with (`link:<kind>`). */
export const ROUNDS_WAIT_REASON = "link:rounds";

/** The reason a risk approval link ask is stored with (`link:<kind>`). */
export const RISK_WAIT_REASON = "link:risk";

/** The link asks on the policy, by the reason they are stored with. */
export const ACTIONABLE_LINK_REASONS = [ROUNDS_WAIT_REASON, RISK_WAIT_REASON] as const;

export type WaitShape = { kind: string; reason: string | null };

export const isActionableWait = (wait: WaitShape): boolean =>
  (ACTIONABLE_WAIT_KINDS as readonly string[]).includes(wait.kind) ||
  (wait.kind === "link" &&
    wait.reason !== null &&
    (ACTIONABLE_LINK_REASONS as readonly string[]).includes(wait.reason));
