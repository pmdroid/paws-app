import type {
  ChangeRef,
  CodeHost,
  OwnComment,
  PullReview,
  Readiness,
  SerialMergeResult,
  LaneGit,
} from "../plugins";
export type {
  SerialMergeResult,
  RebaseResult,
  LaneGit,
  CiRerunResult,
  CiRerunClaims,
} from "../plugins";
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
