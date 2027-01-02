export const CLOSEOUT_ITEM_STATES = [
  "waiting",
  "skipped",
  "exhausted",
  "unsupported",
  "missing",
  "stale",
  "invalid",
  "untrusted",
  "failed",
  "passed",
  "independence",
] as const;
export type CloseoutItemState = (typeof CLOSEOUT_ITEM_STATES)[number];

/* Invariant: What a check's state alone doesn't say. Code decides with this and never with the message, which is only for people. */
export const CLOSEOUT_CHECK_CODES = [
  "setup_failed",
  "no_path_matches",
  "paths_unreadable",
  "policy_changed",
  "timed_out",
  "not_started",
  "carried",
  "from_turn",
] as const;
export type CloseoutCheckCode = (typeof CLOSEOUT_CHECK_CODES)[number];

/* Why: A check that was skipped because the setup failed never ran, and the commit still needs it. */
export function settledCheck(check: { state: string; code?: CloseoutCheckCode }): boolean {
  return check.state === "passed" || (check.state === "skipped" && check.code !== "setup_failed");
}

/* Invariant: Why Closeout asked a person. Code decides with this and never with the question, which is only for people. */
export const CLOSEOUT_HELP_CAUSES = [
  "preparation_failed",
  "branch_rewritten",
  "no_session_model",
  "host_unreachable",
] as const;
export type CloseoutHelpCause = (typeof CLOSEOUT_HELP_CAUSES)[number];

export const CLOSEOUT_STEP_STATES = [
  "pending",
  "running",
  "passed",
  "failed",
  "blocked",
  "skipped",
  "exhausted",
] as const;
export type CloseoutStepState = (typeof CLOSEOUT_STEP_STATES)[number];

export const CLOSEOUT_STEP_KINDS = ["setup", "command", "review"] as const;
export type CloseoutStepKind = (typeof CLOSEOUT_STEP_KINDS)[number];

/* Why: A step that finished stays finished. Only a new round, or a retry on purpose, may start it again. */
export type CloseoutStepCause = "round" | "retry" | "progress" | "result";
