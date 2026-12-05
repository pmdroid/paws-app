import type { EarlierFinding, ReviewProducer } from "../closeout-spec";
import type { CandidateIdentity, Finding } from "./types";

/**
 * The gate evaluates independence from the producer recorded by the reviewer.
 */
export type ReviewRequest = {
  worktree: string;
  taskId: string;
  itemId: string;
  base: string;
  head: string;
  candidate: CandidateIdentity;
  prompt?: string;
  earlier?: readonly EarlierFinding[];
};

export type ReviewResult = ReviewProducer & {
  findings: Finding[];
  tokens?: number;
};

export interface CodexReviewer {
  review(request: ReviewRequest): Promise<ReviewResult>;
}
