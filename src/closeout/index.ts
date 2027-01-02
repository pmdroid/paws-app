export { createFakeCloseoutGate } from "./fake";
export type { FakeCloseoutGate } from "./fake";
export { awaitsVisualReview, createCloseoutGate } from "./gate";
export type { CloseoutGate, CloseoutRunInput, CloseoutVerdict } from "./gate";
export type { CloseoutGateOptions } from "./gate";

export { writeVerdictReport } from "./report";
export type { Reviewer, ReviewRequest, ReviewResult } from "./reviewer";
export {
  evaluateCandidate,
  evidencePath,
  PolicyFetchError,
  readReviewRounds,
  reviewRecordsAt,
  runCloseoutGate,
  snapshotRetryBaseline,
  storedReviewFindings,
  taskReviewRecords,
} from "./run";
export { bugClass } from "./rounds";
export type { ReviewRounds } from "./rounds";
export {
  loggedSessionCloseout,
  readSessionCloseout,
  readTaskSessionCloseout,
  sessionCloseoutPath,
  sessionCloseoutResult,
  writeSessionCloseout,
} from "./session-report";
export type { Evaluation } from "./run";
export {
  formatEvidenceSummary,
  formatFixFeedback,
  formatPullRequestCloseout,
  formatRulecheckFindings,
  omittedFindings,
  reviewFindingLines,
  reviewFindingText,
  savedCloseoutResult,
} from "./summary";
export type {
  GateResult,
  RuleApproval,
  ReviewFindings,
  RulecheckEvaluation,
  StoredReviewFinding,
} from "./types";

export { buildCheckRecord } from "./check-record";
export type { CheckRecord } from "./check-record";
export { bypassable, bypassSummary } from "./bypass";
export type { CloseoutBypass } from "./bypass";
