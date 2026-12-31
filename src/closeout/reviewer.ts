import type { EarlierFinding, ReviewProducer, IssueMatch, IssueMatchMode } from "../closeout-spec";
import type { CandidateIdentity, Finding } from "./types";

export type ReviewRequest = {
  worktree: string;
  taskId: string;
  itemId: string;
  base: string;
  head: string;
  policyDigest: string;
  round: number;
  candidate: CandidateIdentity;
  prompt?: string;
  issueMatch?: IssueMatchMode;
  earlier?: readonly EarlierFinding[];
};

export type ReviewResult = ReviewProducer & {
  findings: Finding[];
  issueMatch?: IssueMatch;
  tokens?: number;
  durationMs?: number;
};

export interface Reviewer {
  review(request: ReviewRequest): Promise<ReviewResult>;
}
