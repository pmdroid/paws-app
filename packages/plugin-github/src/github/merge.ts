import { journalCaught } from "../runtime";
import {
  defaultGitExec,
  git,
  gitEnv,
  gitFailureReason,
  scrubGitErrors,
  redact,
  withCredential,
  publicationRemote,
  gitTempDirectory,
  pushOutageCause,
  isGitCommandError,
  GitCommandError,
  type GitExec,
} from "../git";
import { BranchMovedError, UPSTREAM_MAIN_REF } from "../host-fault";
import { isTransient, branchForIssue, githubHttpsUrl, sleep as pause } from "../helpers";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { acquireOperationToken } from "./auth/provider";
import type { GitHubTokenProvider } from "./auth/types";
import { repositoryGet } from "./compare";
import { comparedOverlap, mainOverlap } from "./overlap";
import { pushDenial, pushWithLease } from "./push";
import { compareOnGitHub, readMainOnGitHub, sameRangePatchesOnGitHub } from "./merge-reads";
import { readBranchTip } from "./pull-head";
import { type GitHubClient } from "./types";

/* Why: What stopped the Git work of a merge. */
export type StoppedMerge = {
  merged: false;
  outcome:
    | "blocked"
    | "conflict"
    | "rebase_failed"
    | "push_rejected"
    | "sha_moved"
    | "merge_denied"
    | "unknown";
  branch: string;
  base?: string;
  head?: string;
  message: string;
  conflictFiles?: string[];
};

export type SerialMergeInput = {
  worktree: string;
  ref?: string;
  storedCandidate?: boolean;
  expectedHead?: string;
  issue: string;
  branchKey?: string;
  branch?: string;
  owner: string;
  repo: string;
  /* Why: `main` when it isn't set. */
  baseBranch?: string;
  prNumber: number;
  appId: string;
  installationId: string;
  privateKeyPem: string;
  client: GitHubClient;
  /* Invariant: When set, push and merge each ask this provider. Otherwise the App mint path is
   * used.
   */
  tokenProvider?: GitHubTokenProvider;
  remoteUrl?: string;
  now?: () => Date;
  gitExec?: GitExec;
  // Security: Observability for the host. Do not log the token.
  onCredential?: (purpose: "push" | "merge", token: string) => void;
  commitEnv?: Record<string, string>;
  sleep?: (ms: number) => Promise<void>;
  isCancelled?: () => Promise<boolean>;
};

type GitInput = Omit<SerialMergeInput, "issue" | "prNumber">;

/* Why: A stored commit has no working copy that could hold uncommitted changes. */
export async function mergeCheckoutDirty(input: GitInput): Promise<boolean> {
  if (input.ref) return false;
  const gitExec = input.gitExec ?? defaultGitExec();
  return (await git(input.worktree, ["status", "--porcelain"], gitExec)) !== "";
}

export type MergeHeads = { base: string; head: string; containsMain: boolean };

export async function readMergeHeads(input: GitInput): Promise<MergeHeads> {
  const ref = input.ref ?? "HEAD";
  if (input.storedCandidate) return storedHeads(input, ref);
  const token = await operationToken(input, "merge");
  input.onCredential?.("merge", token);
  const url = input.remoteUrl ?? githubHttpsUrl(input.owner, input.repo);
  return mirrorHeads(input, ref, url, token, input.gitExec ?? defaultGitExec());
}

/* Why: The files that both main and the branch changed, so they need a new check together. */
export async function readSharedFiles(
  input: GitInput & { fromGitHub?: boolean },
  heads: { main: string; head: string },
  packages: readonly string[],
): Promise<string[]> {
  if (!input.fromGitHub)
    return (
      await mainOverlap(input.worktree, packages, input.gitExec ?? defaultGitExec(), input.ref)
    ).shared;
  const token = await operationToken(input, "merge");
  const get = repositoryGet({
    client: input.client,
    token,
    owner: input.owner,
    repo: input.repo,
  });
  return (await comparedOverlap(get, heads.main, heads.head, packages)).shared;
}

async function storedHeads(input: GitInput, ref: string) {
  if (!/^[0-9a-f]{40}$/.test(ref)) throw new Error(`${ref} is not a stored candidate commit`);
  const base = await readMainOnGitHub(input);
  return { base, head: ref, containsMain: (await compareOnGitHub(input, base, ref)).contains };
}

async function mirrorHeads(
  input: GitInput,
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

export type RebaseResult =
  | { rebased: true; branch: string; base: string; head: string }
  | { rebased: false; result: StoppedMerge };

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
  const token = await operationToken(input, "merge", signal);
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
    ? (await compareOnGitHub(read, await readMainOnGitHub(read, input.baseBranch), heads.rebased))
        .mergeBase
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

/* Why: `at` is another head that the branch has, `moved` is where GitHub put it. After `unsure` GitHub may still move it. */
export type BranchRefusal = { refused: string; moved?: string; at?: string; unsure?: true };

export async function updateBranchOnGitHub(
  input: SerialMergeInput,
  heads: { head: string; base: string },
  signal: AbortSignal,
): Promise<RebaseResult | BranchRefusal> {
  const branch = laneBranch(input);
  if (typeof branch !== "string") return { rebased: false, result: branch };
  if (await input.isCancelled?.()) return { rebased: false, result: cancelled(branch) };
  const token = await operationToken(input, "push", signal);
  input.onCredential?.("push", token);
  const ask = async (query: string, variables: Record<string, unknown>) => {
    signal.throwIfAborted();
    const response = await input.client.request({
      timeoutMs: 120_000,
      method: "POST",
      path: "/graphql",
      token,
      body: { query, variables },
      signal,
    });
    const body = (response.body ?? {}) as GraphqlAnswer;
    const errors = (body.errors ?? []).map((error) => error.message ?? "").filter(Boolean);
    if (response.status !== 200 || body.errors?.length)
      return {
        body,
        error: errors.join("; ") || `status ${response.status}`,
        /* Why: GitHub answers 200 with these words when its own server failed. */
        refused: response.status === 200 && !errors.some((error) => /went wrong/i.test(error)),
      };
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
  if (!read) return { refused: "GitHub could not read the pull request", unsure: true };
  if (read.head !== heads.head)
    return { refused: `the branch is at ${read.head.slice(0, 7)}`, at: read.head };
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
    return {
      refused: `GitHub did not update the branch: ${updated.error}`,
      ...(updated.refused ? {} : { unsure: true }),
    };
  }
  let rebased = updated.body.data?.updatePullRequestBranch?.pullRequest?.headRefOid ?? heads.head;
  for (let reads = 0; rebased === heads.head && reads < UPDATE_BRANCH_READS; reads++) {
    await (input.sleep ?? pause)(1_000);
    rebased = (await readHead())?.head ?? heads.head;
  }
  if (rebased === heads.head) return { refused: "GitHub did not move the branch", unsure: true };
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

const DENIAL_REASON_LIMIT = 500;

export function denialReason(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined;
  const first = Array.isArray(body.errors) ? body.errors[0] : undefined;
  const detail = typeof first === "string" ? first : isRecord(first) ? first.message : undefined;
  const parts = [body.message, detail].filter(
    (part): part is string => typeof part === "string" && part.trim() !== "",
  );
  const reason = [...new Set(parts.map((part) => part.trim()))].join(": ");
  return reason === "" ? undefined : reason.slice(0, DENIAL_REASON_LIMIT);
}

function laneBranch(input: SerialMergeInput): string | StoppedMerge {
  if (!Number.isInteger(input.prNumber) || input.prNumber < 1)
    return {
      merged: false,
      outcome: "merge_denied",
      branch: input.branch ?? safeBranch(input.branchKey ?? input.issue),
      message: "pull number is invalid",
    };
  return input.branch ?? branchForIssue(input.branchKey ?? input.issue);
}

function cancelled(branch: string): StoppedMerge {
  return { merged: false, outcome: "blocked", branch, message: "merge cancelled" };
}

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
    const token = await operationToken(input, "push", deadline);
    return await withCredential(token, gitExec, async (helper) => {
      const bounded = scrubGitErrors(token, (args, options) =>
        gitExec([...helper.argsPrefix, ...args], {
          ...options,
          env: { ...helper.env, ...options.env, ...CLONE_ISOLATION },
          signal: options.signal ? AbortSignal.any([options.signal, deadline]) : deadline,
        }),
      );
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
): Promise<{ ok: true; base: string; head: string } | { ok: false; result: StoppedMerge }> {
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
      if (pushOutageCause(error) || error instanceof BranchMovedError)
        await git(input.worktree, ["reset", "--hard", before], gitExec);
      if (error instanceof BranchMovedError)
        return {
          ok: false,
          result: { merged: false, outcome: "sha_moved", branch, message: error.message },
        };
      const denial =
        isGitCommandError(error) || pushOutageCause(error)
          ? pushDenial(gitFailureReason(minted, error), {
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

const COMMIT_MESSAGE_LIMIT = 32 * 1024;
const TRAILERS_LIMIT = 4 * 1024;
const TRUNCATED_LINE = "… message truncated by Paws";

export function capCommitMessage(message: string): string {
  const bytes = Buffer.from(message);
  if (bytes.length <= COMMIT_MESSAGE_LIMIT) return message;
  const ending = `\n${TRUNCATED_LINE}${lastTrailers(message)}`;
  const room = COMMIT_MESSAGE_LIMIT - Buffer.byteLength(ending);
  const kept = new TextDecoder().decode(bytes.subarray(0, room)).replace(/\uFFFD+$/, "");
  return `${kept}${ending}`;
}

/* Why: Git reads the credit and the session line only from the last block, so a cut message keeps it. */
function lastTrailers(message: string): string {
  const text = message.trimEnd();
  const start = text.lastIndexOf("\n\n");
  const block = start === -1 ? "" : text.slice(start);
  const trailers = block
    .trim()
    .split("\n")
    .every((line) => /^[A-Za-z0-9-]+:[ \t]+\S/.test(line));
  return trailers && Buffer.byteLength(block) <= TRAILERS_LIMIT ? `${block}\n` : "";
}

function operationToken(
  input: FetchUpstreamMainInput,
  purpose: "push" | "merge",
  signal?: AbortSignal,
): Promise<string> {
  return acquireOperationToken(
    {
      tokenProvider: input.tokenProvider,
      signal,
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
