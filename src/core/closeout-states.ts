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
