import type { MemberGitHubIdentity, RepositoryPermission } from "../core";
import type { GitExec } from "../git";
import type { CiRerunClaims, CiRerunResult, LaneGit, PullCi, PullMergeable } from "./merge-api";
export type * from "./merge-api";
import type { CodeHost } from "./code-host-api";
type Call = { signal?: AbortSignal };
type OnBranch = Call & { branch: string };
type OnPull = Call & { number: number };

export type CiRerunTarget =
  | { prNumber: number }
  | { candidate: { head: string } & ({ run: number } | { runs: number[] }) };

/* Why: Where the Git work of a merge happens. */
export type MergeCheckout = {
  worktree: string;
  ref?: string;
  storedCandidate?: true;
  branch: string;
  issue: string;
  commitEnv?: Record<string, string>;
  /* Why: Without mirrors, Paws compares the changed files on GitHub. */
  fromGitHub: boolean;
};

/* Invariant: One repository on the code host, signed in. The loop reads and changes it only through
 * this, so the loop needs nothing from the host's own package. Core gets null instead when no host
 * is connected, and for a repository on this machine.
 */
export interface RepositoryHost {
  readonly appId: string;
  readonly installationId: string;
  /* Security: Text from the host never shows these. */
  readonly secrets: readonly string[];
  /* Why: The changes, checks and merges that every code host offers. */
  readonly host: CodeHost;
  /* Invariant: Checks before every write that this publication may go on. */
  guarded(guard: PublicationGuard): RepositoryHost;
  /* Why: Finds out before a run starts that the host refuses the sign-in. */
  checkAccess(): Promise<void>;
  authorizeMerge(): Promise<void>;
  mergeGit(
    checkout: MergeCheckout,
    prNumber: number,
    run: { isCancelled(): Promise<boolean>; sleep(ms: number): Promise<void> },
  ): LaneGit;
  failedBeforeRepositoryCode(
    head: string,
    runs: readonly number[],
    signal?: AbortSignal,
  ): Promise<boolean>;

  canPush(call?: Call): Promise<boolean>;
  pushBranch(input: {
    worktree: string;
    ref?: string;
    candidate?: string;
    expected: string | null;
    issue: string;
    branchKey?: string;
    branch?: string;
    ci?: boolean;
    gitExec?: GitExec;
  }): Promise<{ branch: string; head: string }>;
  fetchUpstreamMain(worktree: string): Promise<string>;
  branchTip(input: OnBranch): Promise<string | null>;
  branchContains(input: OnBranch & { sha: string }): Promise<{
    head: string | null;
    contains: boolean;
    commits: { sha: string; author: string; subject: string }[];
  }>;
  branchWork(
    input: OnBranch,
  ): Promise<{ pull: "open" | "closed" | "merged" | null; commits: number }>;
  memberCommit(
    input: OnBranch & { sha: string },
    members: readonly MemberGitHubIdentity[],
  ): Promise<boolean>;
  commit(input: Call & { sha: string }): Promise<{ subject: string }>;
  deleteBranch(input: OnBranch & { expected: string }): Promise<void>;
  deleteHiddenRef(input: Call & { ref: string }): Promise<boolean>;
  storeEvidenceFiles(
    input: Call & { issue: string; files: readonly { bytes: Uint8Array; extension: string }[] },
  ): Promise<string[]>;

  openPullOnPrefix(input: Call & { prefix: string }): Promise<boolean>;
  openPullHead(input: OnPull): Promise<string | null>;
  mergedPullHeads(input: OnBranch): Promise<string[]>;
  pullMerge(
    input: OnPull,
  ): Promise<{ merged: false } | { merged: true; sha: string | null; url: string | null }>;
  pullMergeable(input: OnPull & { reads?: number }): Promise<PullMergeable | null>;
  leaveMergeQueue(input: OnPull): Promise<"left" | "not_queued" | "merged" | "closed">;
  reviewThreads(number: number): Promise<ReviewThread[]>;
  recentFeedback(input: OnPull): Promise<FeedbackBatch[]>;
  react(input: { commentId: number; on: "review" | "conversation" }): Promise<void>;
  addLabels(input: {
    number: number;
    labels: string[];
  }): Promise<{ added: string[]; missing: string[] }>;
  removeLabels(input: {
    number: number;
    labels: string[];
  }): Promise<{ removed: string[]; missing: string[] }>;
  publishReport(
    input: OnPull & { name: string; body: string; commitOid: string },
  ): Promise<{ number: number; url: string }>;
  collaboratorPermission(login: string): Promise<RepositoryPermission>;

  pullCi(input: { number: number; head: string }): Promise<PullCi>;
  headChecks(input: Call & { head: string }): Promise<{
    runs: { name: string; app: string | null; status: string }[];
    pushedAt: number | null;
  } | null>;
  rerunFailedCi(input: Call & CiRerunTarget & CiRerunClaims): Promise<CiRerunResult>;
  cancelSupersededCi(
    input: OnBranch & { sha: string; previous: string | null },
  ): Promise<{ cancelled: number[]; refused?: string }>;
}

export type ReviewThreadComment = {
  author: string | null;
  /* Security: Paws trusts a person by this ID, because a login can change hands. */
  authorId?: number;
  bot?: boolean;
  body: string;
  reviewId: number | null;
  databaseId?: number;
};

export type ReviewThread = {
  id?: string;
  path: string | null;
  line: number | null;
  outdated: boolean;
  comments: ReviewThreadComment[];
  openerBot?: boolean;
};

export type PublicationPurpose = "push" | "pr" | "merge" | "ci_rerun" | "ci_read";

export type PublicationGuard = Readonly<{
  current(fresh?: boolean): Promise<void>;
  check(purpose?: PublicationPurpose, merging?: boolean, fresh?: boolean): Promise<void>;
  assertPublishable(pullNumber: number | null): Promise<void>;
  within(signal?: AbortSignal): AbortSignal;
  gitExec: GitExec;
}>;

export type FeedbackBatch = {
  source: "review" | "inline" | "conversation";
  entries: readonly unknown[];
};
