import { journal, journalCaught } from "../journal";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { acquireOperationToken } from "./auth/provider";
import type { GitHubTokenProvider } from "./auth/types";
import { branchForIssue, fixesLine, githubHttpsUrl } from "./branch";
import { githubRateLimitResetAt, repoApiPath } from "./client";
import { defaultGitExec, git, gitEnv, gitFailureReason, redact, withCredential } from "./git";
import { repositoryGet } from "./compare";
import { comparedOverlap, mainOverlap, readUpToDateRule } from "./overlap";
import { publicationRemote } from "./publication";
import { pushDenial, pushWithLease } from "./push";
import { compareOnGitHub, readMainOnGitHub, sameRangePatchesOnGitHub } from "./merge-reads";
import { readBranchTip } from "./pull-head";
import { gitTempDirectory } from "./temp";
import { pushOutageCause } from "./transport";
import { readPullMergeable } from "./pull-mergeable";
import { waitForMergeReadiness, type OwnComment, type Readiness } from "./readiness";
import { readPullReview, type PullReview } from "./review";
import { isTransient, sleep as pause } from "../core";
import {
  BranchMovedError,
  GitCommandError,
  GitHubHttpError,
  SquashServerError,
  UPSTREAM_MAIN_REF,
  type GitExec,
  type GitHubClient,
  type GitHubResponse,
  type SerialMergeResult,
} from "./types";

export type SerialMergeInput = {
  /** The repository the lane's git commands run in: the item worktree or the bare mirror. */
  worktree: string;
  /**
   * The ref that names S in `worktree`; `HEAD` when unset. A runner-backed item has no worktree,
   * so its S is its candidate ref in the bare mirror.
   */
  ref?: string;
  storedCandidate?: boolean;
  expectedHead?: string;
  publishedAt?: (head: string) => number | null | Promise<number | null>;
  issue: string;
  branchKey?: string;
  branch?: string;
  owner: string;
  repo: string;
  prNumber: number;
  appId: string;
  installationId: string;
  privateKeyPem: string;
  client: GitHubClient;
  ownComment?: OwnComment;
  /** When set, push and merge each ask this provider. Otherwise the App mint path is used. */
  tokenProvider?: GitHubTokenProvider;
  remoteUrl?: string;
  now?: () => Date;
  gitExec?: GitExec;
  /** Observability for the host. Do not log the token. */
  onCredential?: (purpose: "push" | "merge", token: string) => void;
  /** Runs after preparation, immediately before the squash PUT can reach GitHub. */
  beforeMergeCall?: (head: string) => Promise<void>;
  /** Rechecks authorization before each initial or retried squash PUT. */
  allowMergeCall?: () => Promise<boolean>;
  beforeSquash?: () => Promise<boolean>;
  commitTitle?: string;
  commitMessage?: string;
  commitEnv?: Record<string, string>;
  sleep?: (ms: number) => Promise<void>;
  isCancelled?: () => Promise<boolean>;
  /**
   * `[merge] main_moved = "overlap"`: compare main's new commits with the pull request's files,
   * grouped by these package roots, when S is behind main.
   */
  overlap?: { packages: readonly string[]; anyFiles?: boolean; fromGitHub?: boolean };
};

/** What the merge lane reads about the branch head S under the repository lock. */
export type PullFacts = {
  branch: string;
  /** S: the branch head Paws holds, which is the head the pull request should carry. */
  head: string;
  /** Main as just fetched. */
  base: string;
  containsMain: boolean;
  /**
   * Only with `overlap`, for S behind main: main's new commits touch none of S's files or package
   * roots, and GitHub does not require branches to be up to date. S may merge without a rebase.
   */
  apart?: boolean;
  /** With `overlap`: the files or package roots main's new commits share with S. */
  shared?: string[];
  /** With `overlap`: GitHub requires branches to be up to date, so S is rebased anyway. */
  upToDateRule?: boolean;
  /** CI and review threads for S, and whether the pull request still carries S. */
  readiness: Readiness;
  review: PullReview;
};

export type PullFactsRead =
  | ({ kind: "facts" } & PullFacts)
  | { kind: "stopped"; result: SerialMergeResult };

/**
 * Fetch main and read the facts `mergeable(S)` needs. Changes nothing: no rebase, no push, no
 * merge. CI that is still pending is read once and not waited for.
 */
export async function readPullFacts(input: SerialMergeInput): Promise<PullFactsRead> {
  const branch = laneBranch(input);
  if (typeof branch !== "string") return { kind: "stopped", result: branch };
  const gitExec = input.gitExec ?? defaultGitExec();
  const ref = input.ref ?? "HEAD";
  // A bare mirror has no work tree to be dirty.
  const status = input.ref ? "" : await git(input.worktree, ["status", "--porcelain"], gitExec);
  if (status !== "")
    return {
      kind: "stopped",
      result: {
        merged: false,
        outcome: "dirty",
        branch,
        message: "worktree has uncommitted changes",
      },
    };
  if (await input.isCancelled?.()) return { kind: "stopped", result: cancelled(branch) };
  const token = await operationToken(input, "merge");
  input.onCredential?.("merge", token);
  const url = input.remoteUrl ?? githubHttpsUrl(input.owner, input.repo);
  const { base, head, containsMain } = input.storedCandidate
    ? await storedHeads(input, ref)
    : await mirrorHeads(input, ref, url, token, gitExec);
  const readiness = await waitForMergeReadiness({
    ...input,
    head,
    token: async () => token,
    releaseWhilePending: true,
  });
  const review = await readPullReview({ ...input, tokenProvider: input.tokenProvider });
  const overlap =
    input.overlap && !containsMain
      ? await readOverlap(input, token, gitExec, { main: base, head })
      : undefined;
  return { kind: "facts", branch, head, base, containsMain, ...overlap, readiness, review };
}

async function storedHeads(input: SerialMergeInput, ref: string) {
  if (!/^[0-9a-f]{40}$/.test(ref)) throw new Error(`${ref} is not a stored candidate commit`);
  const base = await readMainOnGitHub(input);
  return { base, head: ref, containsMain: (await compareOnGitHub(input, base, ref)).contains };
}

async function mirrorHeads(
  input: SerialMergeInput,
  ref: string,
  url: string,
  token: string,
  gitExec: GitExec,
) {
  await fetchMain(input.worktree, url, token, gitExec, input.sleep);
  const base = await git(input.worktree, ["rev-parse", UPSTREAM_MAIN_REF], gitExec);
  const head = await git(input.worktree, ["rev-parse", ref], gitExec);
  const containsMain = await git(
    input.worktree,
    ["merge-base", "--is-ancestor", UPSTREAM_MAIN_REF, ref],
    gitExec,
  ).then(
    () => true,
    () => false,
  );
  return { base, head, containsMain };
}

/**
 * Whether S, behind main, may merge without a rebase under `overlap`. A shared file or package
 * root, GitHub's up-to-date rule, or a rule Paws cannot read all mean it may not.
 */
async function readOverlap(
  input: SerialMergeInput,
  token: string,
  gitExec: GitExec,
  heads: { main: string; head: string },
): Promise<Pick<PullFacts, "apart" | "shared" | "upToDateRule">> {
  const packages = input.overlap?.packages ?? [];
  const { shared } = input.overlap?.anyFiles
    ? { shared: [] as string[] }
    : input.overlap?.fromGitHub
      ? await comparedOverlap(
          repositoryGet({ client: input.client, token, owner: input.owner, repo: input.repo }),
          heads.main,
          heads.head,
          packages,
        )
      : await mainOverlap(input.worktree, packages, gitExec, input.ref);
  if (shared.length > 0) return { apart: false, shared };
  const rule = await readUpToDateRule({
    client: input.client,
    token,
    owner: input.owner,
    repo: input.repo,
    branch: "main",
    prNumber: input.prNumber,
  }).catch((caughtError) => {
    journalCaught(caughtError, "merge.readOverlap.readUpToDateRule", input.issue);
    return null;
  });
  if (rule === true) return { apart: false, shared, upToDateRule: true };
  return { apart: rule === false, shared };
}

export type RebaseResult =
  | { rebased: true; branch: string; base: string; head: string }
  | { rebased: false; result: SerialMergeResult };

/**
 * Rebase the branch onto the fetched main and push it. The new head needs Closeout again, or
 * under `ci` and `overlap` carries the acceptance of the head it was rebased from.
 */
export async function rebaseOntoMain(input: SerialMergeInput): Promise<RebaseResult> {
  const branch = laneBranch(input);
  if (typeof branch !== "string") return { rebased: false, result: branch };
  if (await input.isCancelled?.()) return { rebased: false, result: cancelled(branch) };
  const url = input.remoteUrl ?? githubHttpsUrl(input.owner, input.repo);
  const gitExec = input.gitExec ?? defaultGitExec();
  const pushed = input.storedCandidate
    ? await rebaseInClone(input, input.ref ?? "", url, branch, gitExec)
    : input.ref
      ? await rebaseInCheckout(input, input.ref, url, branch, gitExec)
      : await pushRebased(input, url, branch, gitExec);
  if (!pushed.ok) return { rebased: false, result: pushed.result };
  return { rebased: true, branch, base: pushed.base, head: pushed.head };
}

const RUNNER_REBASED_REF = "refs/paws/runner-rebased";

function namesRef(ref: string): boolean {
  return ref.startsWith("refs/");
}

export async function adoptRunnerRebase(
  input: SerialMergeInput,
  heads: { head: string; base: string; rebased: string; ontoFetchedMain?: boolean },
  signal: AbortSignal,
): Promise<RebaseResult | { refused: string }> {
  const branch = laneBranch(input);
  if (typeof branch !== "string") return { rebased: false, result: branch };
  if (await input.isCancelled?.()) return { rebased: false, result: cancelled(branch) };
  if (input.storedCandidate) return adoptOnGitHub(input, branch, heads, signal);
  const gitExec = input.gitExec ?? defaultGitExec();
  const run = async (args: string[]) =>
    (await gitExec(args, { cwd: input.worktree, env: gitEnv(), signal })).stdout.trim();
  const token = await operationToken(input, "merge");
  const url = input.remoteUrl ?? githubHttpsUrl(input.owner, input.repo);
  await withCredential(
    token,
    gitExec,
    (helper) =>
      helper.exec(
        [...helper.argsPrefix, "fetch", url, `+refs/heads/${branch}:${RUNNER_REBASED_REF}`],
        { cwd: input.worktree, env: helper.env, signal },
      ),
    { sleep: input.sleep },
  ).catch((error: unknown) => {
    signal.throwIfAborted();
    throw new Error(`fetch failed: ${gitFailureReason(token, error)}`, { cause: error });
  });
  if (heads.ontoFetchedMain) await fetchMain(input.worktree, url, token, gitExec, input.sleep);
  const fetched = await run(["rev-parse", RUNNER_REBASED_REF]);
  if (fetched !== heads.rebased) return { refused: `the branch is at ${fetched.slice(0, 7)}` };
  const descends = await run(["merge-base", "--is-ancestor", heads.base, heads.rebased]).then(
    () => true,
    () => false,
  );
  signal.throwIfAborted();
  if (!descends) return { refused: `it does not descend from main ${heads.base.slice(0, 7)}` };
  const oldBase = await run(["merge-base", heads.base, heads.head]);
  const onto = heads.ontoFetchedMain
    ? await run(["merge-base", UPSTREAM_MAIN_REF, heads.rebased])
    : heads.base;
  const [before, after] = await Promise.all([
    patchId(input.worktree, oldBase, heads.head, signal),
    patchId(input.worktree, onto, heads.rebased, signal),
  ]);
  if (before !== after) return { refused: "its patch-id differs from the accepted head's" };
  if (input.ref) {
    if (namesRef(input.ref)) await run(["update-ref", input.ref, heads.rebased, heads.head]);
  } else await run(["reset", "--hard", heads.rebased]);
  return { rebased: true, branch, base: onto, head: heads.rebased };
}

async function adoptOnGitHub(
  input: SerialMergeInput,
  branch: string,
  heads: { head: string; base: string; rebased: string; ontoFetchedMain?: boolean },
  signal: AbortSignal,
): Promise<RebaseResult | { refused: string }> {
  const read = { ...input, signal };
  const tip = await readBranchTip({ ...read, branch });
  if (tip !== heads.rebased)
    return { refused: `the branch is at ${tip?.slice(0, 7) ?? "no commit"}` };
  const descends = (await compareOnGitHub(read, heads.base, heads.rebased)).contains;
  signal.throwIfAborted();
  if (!descends) return { refused: `it does not descend from main ${heads.base.slice(0, 7)}` };
  const oldBase = (await compareOnGitHub(read, heads.base, heads.head)).mergeBase;
  const onto = heads.ontoFetchedMain
    ? (await compareOnGitHub(read, await readMainOnGitHub(read), heads.rebased)).mergeBase
    : heads.base;
  const same = await sameRangePatchesOnGitHub(
    read,
    { from: oldBase, to: heads.head },
    { from: onto, to: heads.rebased },
  );
  signal.throwIfAborted();
  if (!same) return { refused: "its patch-id differs from the accepted head's" };
  return { rebased: true, branch, base: onto, head: heads.rebased };
}

const pullBranchQuery = `query PullRequestBranch($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      id
      headRefOid
    }
  }
}`;

const updateBranchMutation = `mutation UpdatePullRequestBranch($id: ID!, $expectedHead: GitObjectID!) {
  updatePullRequestBranch(
    input: { pullRequestId: $id, expectedHeadOid: $expectedHead, updateMethod: REBASE }
  ) {
    pullRequest {
      headRefOid
    }
  }
}`;

type GraphqlAnswer = {
  data?: {
    repository?: { pullRequest?: { id?: string; headRefOid?: string } | null } | null;
    updatePullRequestBranch?: { pullRequest?: { headRefOid?: string } | null } | null;
  } | null;
  errors?: { message?: string }[];
};

const UPDATE_BRANCH_READS = 10;

/**
 * `[merge] main_moved = "ci"` with `[github_access] mirrors = false`: GitHub rebases the pull request onto
 * main through `updatePullRequestBranch`, guarded by the head the lane read. The head GitHub made is
 * adopted only when its patch-id matches the accepted head's. A conflict is the lane's conflict; any
 * other refusal leaves the branch where it was and is returned as `refused`.
 */
export async function updateBranchOnGitHub(
  input: SerialMergeInput,
  heads: { head: string; base: string },
  signal: AbortSignal,
): Promise<RebaseResult | { refused: string; moved?: string }> {
  const branch = laneBranch(input);
  if (typeof branch !== "string") return { rebased: false, result: branch };
  if (await input.isCancelled?.()) return { rebased: false, result: cancelled(branch) };
  const token = await operationToken(input, "push");
  input.onCredential?.("push", token);
  const ask = async (query: string, variables: Record<string, unknown>) => {
    signal.throwIfAborted();
    const response = await input.client.request({
      method: "POST",
      path: "/graphql",
      token,
      body: { query, variables },
      signal,
    });
    const body = (response.body ?? {}) as GraphqlAnswer;
    const errors = (body.errors ?? []).map((error) => error.message ?? "").filter(Boolean);
    if (response.status !== 200 || body.errors?.length)
      return { body, error: errors.join("; ") || `status ${response.status}` };
    return { body, error: null };
  };
  const readHead = async () => {
    const read = await ask(pullBranchQuery, {
      owner: input.owner,
      repo: input.repo,
      number: input.prNumber,
    });
    const pull = read.body.data?.repository?.pullRequest;
    return read.error === null && pull?.id && pull.headRefOid
      ? { id: pull.id, head: pull.headRefOid }
      : null;
  };
  const read = await readHead();
  if (!read) return { refused: "GitHub could not read the pull request" };
  if (read.head !== heads.head) return { refused: `the branch is at ${read.head.slice(0, 7)}` };
  const updated = await ask(updateBranchMutation, { id: read.id, expectedHead: heads.head });
  if (updated.error !== null) {
    if (/conflict/i.test(updated.error))
      return {
        rebased: false,
        result: {
          merged: false,
          outcome: "conflict",
          branch,
          base: heads.base,
          message: "rebase conflict",
        },
      };
    return { refused: `GitHub did not update the branch: ${updated.error}` };
  }
  let rebased = updated.body.data?.updatePullRequestBranch?.pullRequest?.headRefOid ?? heads.head;
  for (let reads = 0; rebased === heads.head && reads < UPDATE_BRANCH_READS; reads++) {
    await (input.sleep ?? pause)(1_000);
    rebased = (await readHead())?.head ?? heads.head;
  }
  if (rebased === heads.head) return { refused: "GitHub did not move the branch" };
  const adopted = await adoptRunnerRebase(
    input,
    { ...heads, rebased, ontoFetchedMain: true },
    signal,
  ).catch((error: unknown) => {
    signal.throwIfAborted();
    return { refused: error instanceof Error ? error.message : String(error) };
  });
  return "refused" in adopted ? { ...adopted, moved: rebased } : adopted;
}

async function patchId(
  worktree: string,
  from: string,
  to: string,
  signal: AbortSignal,
): Promise<string> {
  const env = gitEnv();
  const diff = spawn(
    "git",
    ["diff", "--binary", "--no-ext-diff", "--no-textconv", "--no-renames", from, to],
    { cwd: worktree, env, signal, stdio: ["ignore", "pipe", "pipe"] },
  );
  const id = spawn("git", ["patch-id", "--stable"], {
    cwd: worktree,
    env,
    signal,
    stdio: ["pipe", "pipe", "pipe"],
  });
  id.stdin.on("error", () => diff.kill());
  diff.stdout.pipe(id.stdin);
  let stdout = "";
  id.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  const exited = (child: ReturnType<typeof spawn>) =>
    new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
  const [diffCode, idCode] = await Promise.all([exited(diff), exited(id)]);
  signal.throwIfAborted();
  if (diffCode !== 0 || idCode !== 0)
    throw new GitCommandError(["patch-id", from, to], `git exited ${diffCode ?? idCode}`);
  return stdout.trim().split(" ")[0] ?? "";
}

/**
 * Squash-merge the pull request only if main is still the `base` the facts were read against, CI and
 * review threads for `head` are still ready, and GitHub still carries `head`. GitHub's expected-head guard covers the pull request head only, so
 * main is fetched again first: a newer main is reported as `sha_moved` and the lane reads again.
 * GitHub refusing a moved head with 409 is `sha_moved` too. Neither is retried here. A pull request
 * GitHub reports as conflicting is not sent, and GitHub refusing it for a conflict is `conflict`. A
 * refusal because the base branch was modified is sent again after 30 s, up to three times.
 */
export async function squashPull(
  input: SerialMergeInput,
  expected: { head: string; base: string },
  summary: string,
): Promise<SerialMergeResult> {
  const expectedHead = expected.head;
  const branch = laneBranch(input);
  if (typeof branch !== "string") return branch;
  if (await input.isCancelled?.()) return cancelled(branch);
  const token = await operationToken(input, "merge");
  input.onCredential?.("merge", token);
  const gitExec = input.gitExec ?? defaultGitExec();
  const url = input.remoteUrl ?? githubHttpsUrl(input.owner, input.repo);
  const ready = async (): Promise<SerialMergeResult | null> => {
    const baseNow = input.storedCandidate
      ? await readMainOnGitHub(input)
      : await fetchMain(input.worktree, url, token, gitExec, input.sleep).then(() =>
          git(input.worktree, ["rev-parse", UPSTREAM_MAIN_REF], gitExec),
        );
    if (baseNow !== expected.base)
      return {
        merged: false,
        outcome: "sha_moved",
        branch,
        base: baseNow,
        head: expectedHead,
        message: "main moved before merge",
      };
    // CI or review threads can change while main is fetched, and GitHub's expected-head guard only
    // refuses a moved head. Read them once more for S; anything but ready stops the squash.
    const recheck = await waitForMergeReadiness({
      ...input,
      head: expectedHead,
      token: async () => token,
      releaseWhilePending: true,
    });
    if (recheck.outcome !== "ready")
      return {
        merged: false,
        outcome: recheck.outcome === "sha_moved" ? "sha_moved" : "blocked",
        branch,
        head: expectedHead,
        message: recheck.message,
        readiness: recheck,
      };
    // A stop or withdrawn publication during the reads must still win.
    return (await input.isCancelled?.()) ? cancelled(branch) : null;
  };
  const stopped = await ready();
  if (stopped) return stopped;
  const pull = await readPullMergeable({
    ...pullCredentials(input),
    ...(input.sleep ? { sleep: input.sleep } : {}),
  });
  const conflict = (message: string): SerialMergeResult => ({
    merged: false,
    outcome: "conflict",
    branch,
    base: expected.base,
    head: expectedHead,
    message,
  });
  if (pull?.merges === "conflict" && pull.head === expectedHead)
    return conflict("GitHub reports the pull request conflicts");
  if (input.beforeSquash && ((await input.beforeSquash()) || (await input.isCancelled?.())))
    return cancelled(branch);
  let attempt = await squash(input, token, branch, expectedHead, summary, ready);
  for (let retry = 0; baseModified(attempt); retry++) {
    if (retry === BASE_MODIFIED_RETRIES) return conflict("GitHub kept refusing: main moved");
    await (input.sleep ?? pause)(BASE_MODIFIED_RETRY_MS);
    const again = await ready();
    if (again) return again;
    attempt = await squash(input, token, branch, expectedHead, summary, ready);
  }
  const sent = attempt;
  const failed = sent instanceof SquashServerError || (sent !== null && "stopped" in sent);
  if (failed && (await pullUnmerged(input, token))) {
    if ("stopped" in sent) return sent.stopped;
    throw sent;
  }
  const merged = failed ? null : sent;
  // A server error or an unreadable success response can arrive after GitHub committed the merge.
  // Keep the caller's durable marker until a pull request read establishes the outcome.
  if (
    merged === null ||
    merged.status >= 500 ||
    merged.status === 408 ||
    (merged.status === 200 && (!isRecord(merged.body) || typeof merged.body.merged !== "boolean"))
  )
    return {
      merged: false,
      outcome: "unknown",
      branch,
      head: expectedHead,
      message: "Waiting for GitHub to confirm the squash outcome.",
    };
  if (merged.status === 409)
    return {
      merged: false,
      outcome: "sha_moved",
      branch,
      head: expectedHead,
      message: "pull request head changed before merge",
    };
  if (merged.status !== 200 || !isRecord(merged.body) || merged.body.merged !== true) {
    const reason = denialReason(merged.body);
    if (merged.status === 405 && /merge conflict/i.test(reason ?? ""))
      return conflict(`GitHub refused the merge: ${reason}`);
    // A required check can fail after the readiness read and before GitHub's merge call. Re-read
    // it so the lane takes the CI-failed path instead of asking a person to retry the merge.
    if (merged.status === 405 && REQUIRED_CHECK_FAILING.test(reason ?? "")) {
      const recheck = await waitForMergeReadiness({
        ...input,
        head: expectedHead,
        token: async () => token,
        releaseWhilePending: true,
      });
      if (recheck.outcome === "ci_failed" || recheck.outcome === "pending")
        return {
          merged: false,
          outcome: "blocked",
          branch,
          head: expectedHead,
          message: recheck.message,
          readiness: recheck,
        };
    }
    if (merged.status !== 401 && merged.status !== 403 && pull?.behind === true) {
      const base = await behindMain(input, token, gitExec, url);
      if (base !== null)
        return {
          merged: false,
          outcome: "sha_moved",
          branch,
          base,
          head: expectedHead,
          message: "GitHub refused the merge: the branch is behind main",
        };
    }
    return {
      merged: false,
      outcome: "merge_denied",
      branch,
      head: expectedHead,
      summary,
      status: merged.status,
      ...(reason ? { reason } : {}),
      message: `merge failed with status ${merged.status}${reason ? `: ${reason}` : ""}`,
    };
  }
  const sha = typeof merged.body.sha === "string" ? merged.body.sha : undefined;
  return {
    merged: true,
    outcome: "merged",
    branch,
    head: expectedHead,
    ...(sha ? { sha } : {}),
    summary,
  };
}

const REQUIRED_CHECK_FAILING = /required status check "[^"]*" is failing/i;

const BASE_MODIFIED_RETRIES = 3;
const BASE_MODIFIED_RETRY_MS = 30_000;

function baseModified(sent: Awaited<ReturnType<typeof squash>>): boolean {
  return (
    sent !== null &&
    !(sent instanceof SquashServerError) &&
    !("stopped" in sent) &&
    sent.status === 405 &&
    /base branch was modified/i.test(denialReason(sent.body) ?? "")
  );
}

function pullCredentials(input: SerialMergeInput) {
  const { client, owner, repo, prNumber, tokenProvider } = input;
  return {
    client,
    owner,
    repo,
    prNumber,
    ...(tokenProvider
      ? { tokenProvider }
      : {
          appId: input.appId,
          installationId: input.installationId,
          privateKeyPem: input.privateKeyPem,
        }),
  };
}

async function behindMain(
  input: SerialMergeInput,
  token: string,
  gitExec: GitExec,
  url: string,
): Promise<string | null> {
  try {
    if (input.storedCandidate) {
      const main = await readMainOnGitHub(input);
      return (await compareOnGitHub(input, main, input.ref ?? "")).contains ? null : main;
    }
    await fetchMain(input.worktree, url, token, gitExec, input.sleep);
    const contains = await git(
      input.worktree,
      ["merge-base", "--is-ancestor", UPSTREAM_MAIN_REF, input.ref ?? "HEAD"],
      gitExec,
    ).then(
      () => true,
      () => false,
    );
    return contains ? null : await git(input.worktree, ["rev-parse", UPSTREAM_MAIN_REF], gitExec);
  } catch (error) {
    journalCaught(error, "merge.behindMain", input.issue);
    return null;
  }
}

const DENIAL_REASON_LIMIT = 500;

function denialReason(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined;
  const first = Array.isArray(body.errors) ? body.errors[0] : undefined;
  const detail = typeof first === "string" ? first : isRecord(first) ? first.message : undefined;
  const parts = [body.message, detail].filter(
    (part): part is string => typeof part === "string" && part.trim() !== "",
  );
  const reason = [...new Set(parts.map((part) => part.trim()))].join(": ");
  return reason === "" ? undefined : reason.slice(0, DENIAL_REASON_LIMIT);
}

function laneBranch(input: SerialMergeInput): string | SerialMergeResult {
  if (!Number.isInteger(input.prNumber) || input.prNumber < 1)
    return {
      merged: false,
      outcome: "merge_denied",
      branch: input.branch ?? safeBranch(input.branchKey ?? input.issue),
      message: "pull number is invalid",
    };
  return input.branch ?? branchForIssue(input.branchKey ?? input.issue);
}

function cancelled(branch: string): SerialMergeResult {
  return { merged: false, outcome: "blocked", branch, message: "merge cancelled" };
}

/**
 * A bare mirror has no work tree to rebase in. The rebase runs in a detached checkout of `ref`
 * under the Git temp directory, never under the worktrees, and `ref` moves to the pushed head.
 */
async function rebaseInCheckout(
  input: SerialMergeInput,
  ref: string,
  url: string,
  branch: string,
  gitExec: GitExec,
): Promise<Awaited<ReturnType<typeof pushRebased>>> {
  const before = await git(input.worktree, ["rev-parse", "--verify", `${ref}^{commit}`], gitExec);
  const dir = await gitTempDirectory("paws-rebase-");
  const tree = path.join(dir, "tree");
  try {
    await git(input.worktree, ["worktree", "add", "--detach", tree, before], gitExec);
    const checkout: SerialMergeInput = { ...input, worktree: tree };
    delete checkout.ref;
    const pushed = await pushRebased(checkout, url, branch, gitExec);
    if (pushed.ok && namesRef(ref))
      await git(input.worktree, ["update-ref", ref, pushed.head, before], gitExec);
    return pushed;
  } finally {
    await git(input.worktree, ["worktree", "remove", "--force", tree], gitExec).catch(
      (caughtError) => journalCaught(caughtError, "merge.rebaseInCheckout.remove", input.issue),
    );
    await rm(dir, { recursive: true, force: true });
  }
}

const CLONE_REBASE_MS = 10 * 60_000;
const CLONE_ISOLATION = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_ALLOW_PROTOCOL: "https:file",
  GIT_NO_REPLACE_OBJECTS: "1",
};

async function rebaseInClone(
  input: SerialMergeInput,
  ref: string,
  url: string,
  branch: string,
  gitExec: GitExec,
): Promise<Awaited<ReturnType<typeof pushRebased>>> {
  publicationRemote(url);
  const dir = await gitTempDirectory("paws-rebase-");
  const tree = path.join(dir, "tree");
  const deadline = AbortSignal.timeout(CLONE_REBASE_MS);
  try {
    const ident = /^(.*) <(.*)> /.exec(await git(dir, ["var", "GIT_COMMITTER_IDENT"], gitExec));
    const committer: Record<string, string> = ident
      ? { GIT_COMMITTER_NAME: ident[1]!, GIT_COMMITTER_EMAIL: ident[2]! }
      : {};
    const token = await operationToken(input, "push");
    return await withCredential(token, gitExec, async (helper) => {
      const bounded: GitExec = (args, options) =>
        gitExec([...helper.argsPrefix, ...args], {
          ...options,
          env: { ...helper.env, ...options.env, ...CLONE_ISOLATION },
          signal: options.signal ? AbortSignal.any([options.signal, deadline]) : deadline,
        });
      const fetch = (args: string[], cwd: string) =>
        bounded(args, { cwd, env: {} }).catch((error: unknown) => {
          throw new Error(`fetch failed: ${gitFailureReason(token, error)}`, { cause: error });
        });
      await fetch(["clone", "--filter=blob:none", "--no-checkout", url, tree], dir);
      const present = await git(tree, ["cat-file", "-e", `${ref}^{commit}`], bounded).then(
        () => true,
        () => false,
      );
      if (!present) await fetch(["fetch", "--filter=blob:none", url, ref], tree);
      await git(tree, ["checkout", "-q", "--detach", ref], bounded);
      await fetch(
        ["fetch", "--filter=blob:none", url, `+refs/heads/main:${UPSTREAM_MAIN_REF}`],
        tree,
      );
      const commitEnv = { ...committer, ...input.commitEnv };
      const checkout: SerialMergeInput = { ...input, worktree: tree, commitEnv };
      delete checkout.ref;
      delete checkout.storedCandidate;
      return await pushRebased(checkout, url, branch, bounded, { mainFetched: true });
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function pushRebased(
  input: SerialMergeInput,
  url: string,
  branch: string,
  gitExec: GitExec,
  fetched: { mainFetched?: boolean } = {},
): Promise<{ ok: true; base: string; head: string } | { ok: false; result: SerialMergeResult }> {
  const minted = await operationToken(input, "push");
  input.onCredential?.("push", minted);
  try {
    if (!fetched.mainFetched) await fetchMain(input.worktree, url, minted, gitExec, input.sleep);
    const base = await git(input.worktree, ["rev-parse", UPSTREAM_MAIN_REF], gitExec);
    const before = await git(input.worktree, ["rev-parse", "HEAD"], gitExec);
    const commitExec: GitExec = input.commitEnv
      ? (args, options) =>
          gitExec(args, { ...options, env: { ...options.env, ...input.commitEnv } })
      : gitExec;
    const rebase = await rebaseOnto(input.worktree, UPSTREAM_MAIN_REF, commitExec);
    if (rebase.kind !== "ok") {
      return {
        ok: false,
        result: {
          merged: false,
          outcome: rebase.kind === "conflict" ? "conflict" : "rebase_failed",
          branch,
          base,
          message: rebase.kind === "conflict" ? "rebase conflict" : "rebase failed",
          ...(rebase.kind === "conflict" && rebase.files.length > 0
            ? { conflictFiles: rebase.files }
            : {}),
        },
      };
    }
    try {
      await pushWithLease({
        worktree: input.worktree,
        url,
        branch,
        token: minted,
        gitExec,
        sleep: input.sleep,
        expected: input.expectedHead ?? before,
      });
    } catch (error) {
      // The push waits out the outage: keep the head the lane started from, not one GitHub lacks.
      if (pushOutageCause(error) || error instanceof BranchMovedError)
        await git(input.worktree, ["reset", "--hard", before], gitExec);
      if (error instanceof BranchMovedError)
        return {
          ok: false,
          result: { merged: false, outcome: "sha_moved", branch, message: error.message },
        };
      const denial =
        error instanceof GitCommandError
          ? pushDenial(redact(minted, error.stderr), {
              owner: input.owner,
              repo: input.repo,
              installationId: input.installationId,
            })
          : null;
      throw new Error(`push rejected: ${denial ?? gitFailureReason(minted, error)}`, {
        cause: error,
      });
    }
    const head = await git(input.worktree, ["rev-parse", "HEAD"], gitExec);
    return { ok: true, base, head };
  } catch (error) {
    // A push outage holds the push for the lane to retry; it is not a rejection of this head.
    if (isTransient(error) || pushOutageCause(error)) throw error;
    const message = redact(minted, error instanceof Error ? error.message : String(error));
    journalCaught(message, "merge.pushRebased", input.issue);
    return { ok: false, result: { merged: false, outcome: "push_rejected", branch, message } };
  }
}

export type FetchUpstreamMainInput = Pick<
  SerialMergeInput,
  "worktree" | "owner" | "repo" | "client" | "tokenProvider" | "remoteUrl" | "now" | "gitExec"
> &
  Partial<Pick<SerialMergeInput, "appId" | "installationId" | "privateKeyPem">>;

/** Fetch main into {@link UPSTREAM_MAIN_REF}, as a merge pass does before it rebases. Returns its sha. */
export async function fetchUpstreamMain(input: FetchUpstreamMainInput): Promise<string> {
  const gitExec = input.gitExec ?? defaultGitExec();
  const token = await operationToken(input, "push");
  await fetchMain(
    input.worktree,
    input.remoteUrl ?? githubHttpsUrl(input.owner, input.repo),
    token,
    gitExec,
  );
  return git(input.worktree, ["rev-parse", UPSTREAM_MAIN_REF], gitExec);
}

async function fetchMain(
  worktree: string,
  url: string,
  token: string,
  gitExec: GitExec,
  sleep?: (ms: number) => Promise<void>,
): Promise<void> {
  await withCredential(
    token,
    gitExec,
    async (helper) => {
      try {
        await helper.exec(
          [...helper.argsPrefix, "fetch", url, `+refs/heads/main:${UPSTREAM_MAIN_REF}`],
          { cwd: worktree, env: helper.env },
        );
      } catch (error) {
        throw new Error(`fetch failed: ${gitFailureReason(token, error)}`, { cause: error });
      }
    },
    { sleep },
  );
}

async function rebaseOnto(
  worktree: string,
  onto: string,
  gitExec: GitExec,
): Promise<{ kind: "ok" } | { kind: "conflict"; files: string[] } | { kind: "failed" }> {
  try {
    await git(worktree, ["rebase", onto], gitExec);
    return { kind: "ok" };
  } catch (caughtError2) {
    journalCaught(caughtError2, "merge.rebaseOnto.git", null);
    const gitPath = await git(worktree, ["rev-parse", "--git-path", "rebase-merge"], gitExec).catch(
      (caughtError3) => {
        journalCaught(caughtError3, "merge.rebaseOnto.git", null);
        return "";
      },
    );
    const resolved =
      gitPath === "" ? "" : path.isAbsolute(gitPath) ? gitPath : path.resolve(worktree, gitPath);
    if (resolved !== "" && existsSync(resolved)) {
      const unmerged = await git(
        worktree,
        ["diff", "--name-only", "--diff-filter=U"],
        gitExec,
      ).catch((caughtError4) => {
        journalCaught(caughtError4, "merge.rebaseOnto.git", null);
        return "";
      });
      await git(worktree, ["rebase", "--abort"], gitExec).catch((caughtError5) => {
        journalCaught(caughtError5, "merge.rebaseOnto.git", null);
        return "";
      });
      return { kind: "conflict", files: unmerged.split("\n").filter((file) => file !== "") };
    }
    return { kind: "failed" };
  }
}

const SQUASH_RETRY_MS = [30_000, 120_000];
const COMMIT_MESSAGE_LIMIT = 32 * 1024;
const TRUNCATED_LINE = "… message truncated by Paws";

function capCommitMessage(message: string): string {
  const bytes = Buffer.from(message);
  if (bytes.length <= COMMIT_MESSAGE_LIMIT) return message;
  const room = COMMIT_MESSAGE_LIMIT - Buffer.byteLength(`\n${TRUNCATED_LINE}`);
  const kept = new TextDecoder().decode(bytes.subarray(0, room)).replace(/\uFFFD+$/, "");
  return `${kept}\n${TRUNCATED_LINE}`;
}

async function squash(
  input: SerialMergeInput,
  token: string,
  branch: string,
  head: string,
  summary: string,
  ready: () => Promise<SerialMergeResult | null>,
): Promise<GitHubResponse | SquashServerError | { stopped: SerialMergeResult } | null> {
  const title = input.commitTitle ?? input.issue;
  const message = capCommitMessage(
    `${fixesLine(input.issue)}\n\n${(input.commitMessage ?? summary).trim()}\n`,
  );
  const request: Parameters<GitHubClient["request"]>[0] = {
    method: "PUT",
    path: repoApiPath(input.owner, input.repo, `/pulls/${input.prNumber}/merge`),
    token,
    body: { merge_method: "squash", sha: head, commit_title: title, commit_message: message },
  };
  for (const [attempt, delay] of [...SQUASH_RETRY_MS, null].entries()) {
    if (input.allowMergeCall && !(await input.allowMergeCall())) {
      const stopped: SerialMergeResult = {
        merged: false,
        outcome: "blocked",
        branch,
        head,
        message: "The merge is no longer authorized.",
      };
      return { stopped };
    }
    if (attempt === 0) await input.beforeMergeCall?.(head);
    let response: GitHubResponse;
    try {
      response = await input.client.request(request);
    } catch (error) {
      // Cancellation belongs to the owner. It must retain the marker and propagate normally.
      if (
        (await input.isCancelled?.()) ||
        (error instanceof Error && error.name === "AbortError") ||
        githubRateLimitResetAt(error, Date.now()) !== null
      )
        throw error;
      if (!(error instanceof GitHubHttpError) || error.status < 500) {
        // Only the PUT was attempted here. Preparation and request construction errors propagate.
        journalCaught(error, "merge.squash.request", input.issue);
        return null;
      }
      response = error;
    }
    if (response.status < 500 || response.status > 599)
      return attempt === 0 || (isRecord(response.body) && response.body.merged === true)
        ? response
        : null;
    const body =
      typeof response.body === "string" ? response.body : (JSON.stringify(response.body) ?? "");
    journal(
      `merge.squash ${input.issue}: #${input.prNumber} GitHub HTTP ${response.status}, request id ${response.requestId ?? "none"}, commit_title ${title.length} chars, commit_message ${message.length} chars, body ${body.slice(0, 500)}`,
    );
    if (delay === null) return new SquashServerError(response);
    await (input.sleep ?? pause)(delay);
    const stopped = await ready();
    if (stopped) return { stopped };
  }
  return null;
}

async function pullUnmerged(input: SerialMergeInput, token: string): Promise<boolean> {
  const pull = repoApiPath(input.owner, input.repo, `/pulls/${input.prNumber}`);
  const read = await input.client.request({ method: "GET", path: pull, token }).catch((error) => {
    journalCaught(error, "merge.squash.readPull", input.issue);
    return null;
  });
  return read?.status === 200 && isRecord(read.body) && read.body.merged === false;
}

function operationToken(input: FetchUpstreamMainInput, purpose: "push" | "merge"): Promise<string> {
  return acquireOperationToken(
    {
      tokenProvider: input.tokenProvider,
      client: input.client,
      appId: input.appId,
      installationId: input.installationId,
      privateKeyPem: input.privateKeyPem,
      owner: input.owner,
      repo: input.repo,
      ...(input.now ? { now: input.now() } : {}),
    },
    purpose,
  );
}

function safeBranch(issue: string): string {
  try {
    return branchForIssue(issue);
  } catch (caughtError6) {
    journalCaught(caughtError6, "merge.safeBranch.branchForIssue", null);
    return "paws/invalid";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
