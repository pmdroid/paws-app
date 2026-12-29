import type {
  DecisionDocument,
  DecisionItem,
  Finding,
  Gate,
  RulecheckResult,
} from "../closeout-spec";

export type { CandidateIdentity, DecisionDocument, Finding } from "../closeout-spec";

export const CLOSEOUT_GATE: Gate = "beforePR";

export type ReviewFindings = {
  itemId: string;
  findings: Finding[];
  issueMatch?: import("../core").IssueMatch;
  preExisting?: readonly Finding[];
};

export type StoredReviewFinding = {
  reviewId: string;
  severity: Finding["severity"];
  location: string;
  path: string | null;
  explanation: string;
  status: "fixed" | "open";
};

export type CloseoutMirror = { path: string; ref: string; head?: () => Promise<string> };

export type CloseoutItem = DecisionItem;

export type GateOutcome = "accepted" | "exhausted" | "blocked" | "invalid" | "fix_failed";

export type RulecheckEvaluation = RulecheckResult & { mode: "shadow" | "enforce" };

export type GateResult = {
  rulecheck?: RulecheckEvaluation;
  outcome: GateOutcome;
  taskId: string;
  base: string;
  head: string;
  fixAttempts: number;
  evaluations: number;
  exitCode: number | null;
  decision: DecisionDocument | null;
  summary: string;
  handoff?: string;
  fixesLeft?: number;
  reportPath?: string;
  bypasses?: readonly import("./bypass").CloseoutBypass[];
  ruleApprovals?: RuleApproval[];
  reviewerFault?: string;
  reviewFindings?: ReviewFindings[];
};

export type RuleApproval = {
  id: string;
  summary: string;
  message: string;
  attempt?: number;
  feedback: string;
};
