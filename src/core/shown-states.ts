/* Invariant: Words that the database stores and the dashboard shows. The dashboard can't import the database, so their lists are here. */
export const LINK_ASK_KINDS = [
  "bypass",
  "screenshots",
  "risk",
  "question",
  "rounds",
  "rule",
  "spend",
] as const;
export type LinkAskKind = (typeof LINK_ASK_KINDS)[number];

export const ISSUE_SPLIT_STATUSES = ["asked", "approved", "auto", "rejected", "edited"] as const;
export type IssueSplitStatus = (typeof ISSUE_SPLIT_STATUSES)[number];

export const UNTRUSTED_FEEDBACK_KINDS = [
  "review",
  "review_comment",
  "issue_comment",
  "review_reply",
] as const;
export type UntrustedFeedbackKind = (typeof UNTRUSTED_FEEDBACK_KINDS)[number];

export const EVIDENCE_UPLOAD_STATES = [
  "waiting",
  "sending",
  "confirmed",
  "failed",
  "unsupported",
  "uncertain",
] as const;
export type EvidenceUploadState = (typeof EVIDENCE_UPLOAD_STATES)[number];

export const SESSION_ACTIVITY_KINDS = ["thought", "action", "response", "error"] as const;
export type SessionActivityKind = (typeof SESSION_ACTIVITY_KINDS)[number];

export const RUNNER_STATUSES = ["active", "paused", "draining", "revoked"] as const;
export type RunnerStatus = (typeof RUNNER_STATUSES)[number];

export const ITEM_CI_RUN_KINDS = ["candidate", "pull_request"] as const;
