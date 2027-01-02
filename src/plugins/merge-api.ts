import type { CheckRun, MergeChangeResult } from "./code-host-api";
export type CiCheckState = "passed" | "failed" | "running" | "skipped";

export type CiCheck = {
  name: string;
  state: CiCheckState;
  url: string | null;
  startedAt: string | null;
  completedAt: string | null;
  logTail: string | null;
  logSource: "actions" | "summary" | null;
};

export type WaitingCiCheck = Omit<CiCheck, "state"> & {
  state: CiCheckState | "queued";
  required: boolean;
};

export type FailedCheck = {
  name: string;
  url: string | null;
  logTail?: string | null;
  failsOnBase?: boolean;
};

export type PassedCheck = { name: string; conclusion: string; url: string | null };

export type MainCi = "green" | "pending" | "failed";

export type PullReview = "approved" | "none" | "required" | "changes_requested" | "unreadable";

export type PullMergeable = {
  open: boolean;
  head: string;
  merges: "clean" | "conflict" | "unknown";
  behind?: boolean;
};

export type OwnComment = (comment: { author: string | null; body: string }) => boolean;

export type Readiness = (
  | { outcome: "pending"; checks?: WaitingCiCheck[] }
  | {
      outcome: "ready" | "sha_moved" | "ci_failed";
      checks?: CiCheck[];
      checksForWait?: WaitingCiCheck[];
    }
  /* Invariant: Only `unreadable` is asked again. The code host gave no answer, which says nothing about the change. */
  | { outcome: "blocked"; why: "unreadable" | "closed" | "cancelled"; checks?: undefined }
) & {
  failedChecks?: FailedCheck[];
  failedRuns?: ReadonlyMap<string, CheckRun>;
  waitingChecks?: { name: string; url: string | null }[];
  onlyCancelled?: true;
  missingChecks?: string[];
  /* Why: No check reported and none is required, so nothing can be counted yet. */
  noChecks?: true;
  /* Invariant: The names of the checks that aren't green yet. `beside` counts those that the merge doesn't wait for. */
  waitingFor?: string[];
  beside?: { skipped: number; failed: string[]; running: string[] };
  /* Why: The code host answered and left this part out, which a later read shows. */
  unshown?: "rules" | "behind" | "merges";
  unresolvedThreads?: number;
  threads?: string[];
  passed?: PassedCheck[];
  main?: MainCi;
  pullRunMissing?: { workflows: string[]; head: string };
  pullRunDueAt?: number;
  recheckAt?: number;
};

export type PullCi =
  | { state: "green"; checks: PassedCheck[]; main?: MainCi }
  | { state: "pending"; message: string }
  | {
      state: "failed";
      failedChecks: FailedCheck[];
      checks: CiCheck[];
      waitingChecks?: Readiness["waitingChecks"];
      message?: string;
    }
  | { state: "unknown"; message: string; moved?: true; rateLimitResetAt?: number };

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
  why?: Extract<MergeChangeResult, { outcome: "refused" }>["why"] | "unreadable";
  checkPending?: true;
  failedChecks?: FailedCheck[];
  conflictFiles?: string[];
  checks?: CiCheck[];
  readiness?: Readiness;
  review?: PullReview;
};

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

export type CiRerunResult = { answer: string; rerun?: { head: string; runIds: number[] } };

export type CiRerunClaims = {
  alreadyRerun(head: string): Promise<boolean>;
  claimRerun(head: string): Promise<boolean>;
};
