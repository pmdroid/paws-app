import { git, GitError, commitPatchIds, validateCandidateAttribution } from "../acp";
import { samePatch } from "../closeout-spec";
import { isTransient, type GitCommitPolicy } from "../core";
import {
  copyChangedPaths,
  copyMergeBase,
  readRepositoryCopy,
  type RepositoryCopy,
  type RepositorySource,
} from "../git";
import { numstatLines } from "./route-scope";

const READ_TIMEOUT_MS = 120_000;
const COMMIT = /^[a-f0-9]{40}$/;

export async function validateRemoteCandidateAttribution(
  source: RepositorySource,
  candidate: { base: string; head: string; adoptedPatchIds: readonly string[] },
  policy: GitCommitPolicy,
  memberCommit: (sha: string) => Promise<boolean>,
  signal?: AbortSignal,
): Promise<void> {
  const { base, head, adoptedPatchIds } = candidate;
  if (![base, head].every((sha) => COMMIT.test(sha)))
    throw new Error("Invalid attribution candidate range");
  await readRepositoryCopy(source, signal, async (copy) => {
    const main = await copy.readMain();
    await copy.readCommits([base, head]);
    const commits = (await copy.git(["rev-list", "--parents", head, `^${base}`, `^${main}`]))
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(" "));
    await copy.readTrees(commits.flat());
    if (adoptedPatchIds.length > 0) await readPatches(copy, commits);
    // Why: The check reads any failed merge as a changed one, and an outage isn't one.
    for (const [, first = "", second = ""] of commits.filter((entry) => entry.length === 3))
      await copy.git(["merge-tree", "--write-tree", first, second]).catch((error: unknown) => {
        if (isTransient(error)) throw error;
      });
    await validateCandidateAttribution(
      copy.dir,
      base,
      head,
      policy,
      copy.env,
      signal,
      adoptedPatchIds,
      false,
      memberCommit,
    );
  });
}

export function remoteCommitPatchIds(
  source: RepositorySource,
  shas: readonly string[],
  signal?: AbortSignal,
): Promise<string[]> {
  return readRepositoryCopy(source, signal, async (copy) => {
    const commits = shas.filter((sha) => COMMIT.test(sha));
    await copy.readCommits(commits);
    if (commits.length > 0) {
      const listed = await copy.git(["rev-list", "--no-walk", "--parents", ...commits]);
      await copy.readTrees(listed.split(/\s+/).filter(Boolean));
      await readPatches(
        copy,
        commits.map((sha) => [sha]),
      );
    }
    return commitPatchIds(copy.dir, commits, copy.env, signal);
  });
}

/* Invariant: A replaced line can appear more than once in a file, so the files must match too. */
export async function sameRemoteCandidatePatch(
  source: RepositorySource,
  before: string,
  after: string,
  base: string,
): Promise<boolean> {
  if (before === after) return true;
  if (![before, after, base].every((sha) => COMMIT.test(sha))) return false;
  return readRepositoryCopy(source, readTimeout(), async (copy) => {
    const changed = new Set<string>();
    for (const head of [before, after]) {
      const from = await copyMergeBase(copy, base, head);
      for (const path of await copyChangedPaths(copy, from, head)) changed.add(path);
      await copy.git(["diff", "--numstat", from, head, "--"]);
    }
    const differ = await copyChangedPaths(copy, before, after);
    if (differ.some((path) => changed.has(path))) return false;
    return samePatch(copy.dir, before, after, base, copy.env);
  });
}

export function readRemoteChangedPathsAtHead(
  source: RepositorySource,
  base: string,
  head: string,
): Promise<string[]> {
  return readRepositoryCopy(source, readTimeout(), async (copy) =>
    copyChangedPaths(copy, await copyMergeBase(copy, base, head), head, ["--diff-filter=d"]),
  );
}

export function readRemoteChangedLines(
  source: RepositorySource,
  base: string,
  head: string,
): Promise<number | null> {
  return readRepositoryCopy(source, readTimeout(), async (copy) => {
    const from = await copyMergeBase(copy, base, head);
    await copy.readTrees([from, head]);
    return numstatLines(await copy.git(["diff", "--numstat", "-M", from, head, "--"]));
  });
}

// Invariant: With `start` the range begins at that commit, wherever `main` is now.
export function readRemoteCandidateRange(
  source: RepositorySource,
  head: string,
  start?: string,
): Promise<{ head: string; base: string; commits: number }> {
  if (![head, start ?? head].every((sha) => COMMIT.test(sha)))
    throw new Error("Invalid candidate head");
  return readRepositoryCopy(source, readTimeout(), async (copy) => {
    const from = start ?? (await copy.readMain());
    const base = await copyMergeBase(copy, from, head);
    if (start !== undefined && base !== start)
      throw new Error(`${head.slice(0, 7)} doesn't build on ${start.slice(0, 7)}`);
    return { head, base, commits: await commitCount(copy, from, head) };
  });
}

// Why: An outage must show here, where it can be tried again, and not in the middle of a check.
async function readPatches(copy: RepositoryCopy, commits: readonly (readonly string[])[]) {
  for (const [sha = ""] of commits)
    await copy.git(["diff-tree", "-r", "--numstat", "--no-renames", sha]);
}

async function commitCount(copy: RepositoryCopy, main: string, head: string): Promise<number> {
  const commits = Number((await copy.git(["rev-list", "--count", `${main}..${head}`])).trim());
  if (!Number.isSafeInteger(commits)) throw new Error("Git counted no commits");
  return commits;
}

const readTimeout = () => AbortSignal.timeout(READ_TIMEOUT_MS);

export async function draftConflicts(
  worktree: string,
  upstream: string | null,
  source: RepositorySource | null,
  base: string,
  head: string,
  signal: AbortSignal,
) {
  const conflicts = async (dir: string, main: string, env?: Record<string, string>) => {
    if (main === base) return false;
    try {
      await git(["merge-tree", "--write-tree", main, head], {
        cwd: dir,
        signal,
        ...(env ? { env } : {}),
      });
      return false;
    } catch (error) {
      if (error instanceof GitError && error.code === 1) return true;
      throw error;
    }
  };
  if (source)
    return readRepositoryCopy(source, signal, async (copy) => {
      const main = await copy.readMain();
      await copy.readCommits([head]);
      return conflicts(copy.dir, main, copy.env);
    });
  const main =
    upstream ?? (await git(["rev-parse", "origin/main"], { cwd: worktree, signal })).trim();
  return conflicts(worktree, main);
}
