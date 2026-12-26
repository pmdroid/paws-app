import type { ChangeRef, CodeHost, MergeChangeResult } from "../plugins";
import type { CiCheck, FailedCheck, OwnComment, PullReview, Readiness } from "./readiness";

export type SerialMergeResult = {
  merged: boolean;
  outcome:
    | "merged"
    | "waiting"
    | "rejected"
    | "blocked"
    | "invalid"
    | "exhausted"
    | "conflict"
    | "rebase_failed"
    | "push_rejected"
    | "sha_moved"
    | "merge_denied"
    | "unknown"
    | "dirty"
    | "fix_failed"
    | "ci_failed";
  branch: string;
  base?: string;
  head?: string;
  sha?: string;
  summary?: string;
  message?: string;
  reason?: string;
  why?: Extract<MergeChangeResult, { outcome: "refused" }>["why"];
  failedChecks?: FailedCheck[];
  conflictFiles?: string[];
  checks?: CiCheck[];
  readiness?: Readiness;
  review?: PullReview;
};

export type PullFacts = {
  branch: string;
  head: string;
  base: string;
  containsMain: boolean;
  apart?: boolean;
  shared?: string[];
  upToDateRule?: boolean;
  readiness: Readiness;
  review: PullReview;
};

export type PullFactsRead =
  | ({ kind: "facts" } & PullFacts)
  | { kind: "stopped"; result: SerialMergeResult };

export type RebaseResult =
  | { rebased: true; branch: string; base: string; head: string }
  | { rebased: false; result: SerialMergeResult };

/* Why: The Git work of one merge. Paws does it itself, in a checkout or through a runner. */
export type LaneGit = {
  dirty(): Promise<boolean>;
  heads(): Promise<{ base: string; head: string; containsMain: boolean }>;
  shared(heads: { main: string; head: string }, packages: readonly string[]): Promise<string[]>;
  rebase(from?: string): Promise<RebaseResult>;
  adopt(
    heads: { head: string; base: string; rebased: string; ontoFetchedMain?: boolean },
    signal: AbortSignal,
  ): Promise<RebaseResult | { refused: string }>;
};

export type StateLane = {
  host: CodeHost;
  change: ChangeRef;
  /* Invariant: It throws when Paws may not merge now. */
  authorize?(): Promise<void>;
  /* Invariant: When Paws published this head. Null when it didn't. */
  publishedAt?(head: string): Promise<number | null>;
  ownComment?: OwnComment;
  /* Why: The host app counts how often a merge reads CI. */
  countRead?<T>(head: string, read: () => T): T;
  isCancelled(): Promise<boolean>;
  sleep(ms: number): Promise<void>;
  now(): number;
  signal: AbortSignal;
};

export type MergeLane = StateLane & {
  branch: string;
  git: LaneGit;
  overlap?: { packages: readonly string[]; anyFiles: boolean };
};

export type CiRerunResult = { answer: string; rerun?: { head: string; runIds: number[] } };

export type CiRerunClaims = {
  alreadyRerun(head: string): Promise<boolean>;
  claimRerun(head: string): Promise<boolean>;
};

/* Why: The code host gave no answer about the pull request, so waiting helps and a person can't. */
export class HostReadError extends Error {
  override readonly name = "HostReadError";
  constructor(
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

/* Invariant: The code host didn't take the merge, and Paws saw that the pull request isn't merged. */
export class MergeCallError extends Error {
  override readonly name = "MergeCallError";
  constructor(
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}
