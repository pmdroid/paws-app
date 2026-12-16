import {
  cleanMainMerge,
  commitCoauthorTrailers,
  commitUsesAppBot,
  policyCoauthors,
  commitAttributionCheck,
  type GitCommitPolicy,
} from "../core";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { runGitHubGit } from "./auth";
import { acquireOperationToken } from "./auth/provider";
import { githubHttpsUrl } from "./branch";
import { repoApiPath } from "./client";
import { compareChangedPaths, readTree, repositoryGet } from "./compare";
import { gitEnv } from "./git";
import type { GitHubGitRepository } from "./git-reader";

export async function validateGitHubCandidateAttribution(
  repository: GitHubGitRepository,
  base: string,
  head: string,
  policy: GitCommitPolicy,
  signal?: AbortSignal,
  adoptedPatchIds: readonly string[] = [],
  main?: string,
  mirror?: string,
  memberCommit: (sha: string) => Promise<boolean> = async () => false,
): Promise<void> {
  policyCoauthors(policy);
  const adopted = new Set(adoptedPatchIds);
  if (![base, head].every((sha) => /^[a-f0-9]{40}$/.test(sha)))
    throw new Error("Invalid attribution candidate range");
  const token = await acquireOperationToken(repository, "pr");
  const { get, patchId } = commitPatchIds(repository, token, signal);
  const comparison = await get(`/compare/${base}...${head}?per_page=100&page=1`);
  if (comparison.status !== "ahead" && comparison.status !== "identical")
    throw new Error("Candidate does not descend from its base");
  const total = comparison.total_commits;
  if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0)
    throw new Error("GitHub returned no candidate commit count");
  const onMain = new Set<string>();
  if (main && /^[a-f0-9]{40}$/.test(main) && main !== base)
    await (async () => {
      for (let number = 1; ; number++) {
        const page = await get(`/compare/${base}...${main}?per_page=100&page=${number}`);
        const shas = (Array.isArray(page.commits) ? page.commits : [])
          .map((entry: { sha?: unknown }) => entry.sha)
          .filter((sha: unknown): sha is string => typeof sha === "string");
        shas.forEach((sha: string) => onMain.add(sha));
        if (shas.length < 100) return;
      }
    })().catch(() => onMain.clear());
  let validated = 0;
  const firstParents = new Set([base]);
  const mergeTree = mirrorMergeTree(repository, token, mirror, signal);
  const check = commitAttributionCheck(policy);
  let page = comparison;
  for (let number = 1; validated < total; number++) {
    if (number > 1) page = await get(`/compare/${base}...${head}?per_page=100&page=${number}`);
    if (!Array.isArray(page.commits) || page.commits.length === 0)
      throw new Error("GitHub returned an incomplete candidate range");
    for (const entry of page.commits) {
      validated++;
      if (typeof entry.sha === "string" && onMain.has(entry.sha)) continue;
      if (
        adopted.size > 0 &&
        typeof entry.sha === "string" &&
        adopted.has((await patchId(entry.sha)) ?? "")
      )
        continue;
      const commit = entry.commit;
      if (!commit || typeof commit.message !== "string")
        throw new Error("GitHub returned incomplete commit attribution");
      const metadata = [
        commit.author?.name,
        commit.author?.email,
        commit.committer?.name,
        commit.committer?.email,
      ];
      const bot = commitUsesAppBot(policy, metadata);
      const sha = typeof entry.sha === "string" ? entry.sha : undefined;
      const member = !bot && sha !== undefined && (await memberCommit(sha));
      const merged =
        !bot &&
        !member &&
        (await cleanMainMerge({
          parents: (Array.isArray(entry.parents) ? entry.parents : []).map(
            (parent: { sha?: unknown }) => (typeof parent?.sha === "string" ? parent.sha : ""),
          ),
          tree: typeof commit.tree?.sha === "string" ? commit.tree.sha : "",
          firstParents,
          onMain: async (second) => onMain.has(second),
          mergeTree,
        }));
      if (sha !== undefined) firstParents.add(sha);
      if (merged) continue;
      if (member) check.member(commitCoauthorTrailers(commit.message), sha);
      else check.add(metadata, commitCoauthorTrailers(commit.message), sha);
    }
  }
  if (validated !== total) throw new Error("GitHub returned an inconsistent candidate range");
  check.assert();
}

function mirrorMergeTree(
  repository: GitHubGitRepository,
  token: string,
  mirror: string | undefined,
  signal?: AbortSignal,
) {
  return async (first: string, second: string): Promise<string> => {
    if (!mirror || !existsSync(mirror)) throw new Error("The repository mirror is unavailable");
    const run = async (args: string[]) =>
      (
        await promisify(execFile)("git", ["--git-dir", mirror, "--no-replace-objects", ...args], {
          env: gitEnv(),
          encoding: "utf8",
          signal,
        })
      ).stdout;
    const missing: string[] = [];
    for (const sha of [first, second])
      await run(["cat-file", "-e", `${sha}^{commit}`]).catch(() => missing.push(sha));
    if (missing.length > 0)
      await runGitHubGit({
        operation: "fetch",
        remoteUrl: githubHttpsUrl(repository.owner, repository.repo),
        token,
        cwd: mirror,
        dest: ".",
        objects: missing,
        signal,
      });
    return run(["merge-tree", "--write-tree", first, second]);
  };
}

export async function gitHubCommitPatchIds(
  repository: GitHubGitRepository,
  shas: readonly string[],
  signal?: AbortSignal,
): Promise<string[]> {
  const { patchId } = commitPatchIds(
    repository,
    await acquireOperationToken(repository, "pr"),
    signal,
  );
  const ids: string[] = [];
  for (const sha of shas) {
    const id = await patchId(sha);
    if (id) ids.push(id);
  }
  return ids;
}

function commitPatchIds(repository: GitHubGitRepository, token: string, signal?: AbortSignal) {
  const get = repositoryGet({ ...repository, token, signal });
  const patchId = async (sha: string): Promise<string | null> => {
    if (!/^[a-f0-9]{40}$/.test(sha)) return null;
    const { parents } = await get(`/commits/${sha}?per_page=1`);
    if (!Array.isArray(parents) || parents.length !== 1) return null;
    const diff = await repository.client.request({
      method: "GET",
      path: repoApiPath(repository.owner, repository.repo, `/commits/${sha}`),
      token,
      signal,
      accept: "diff",
    });
    const body = diffBytes(diff.body);
    if (diff.status !== 200 || body === null || body.toString().trim() === "") return null;
    const running = promisify(execFile)("git", ["patch-id", "--stable"], {
      env: gitEnv(),
      encoding: "utf8",
    });
    running.child.stdin?.on("error", () => {}).end(body);
    const id = (await running).stdout.split(" ")[0] ?? "";
    return /^[a-f0-9]{40}$/.test(id) ? id : null;
  };
  return { get, patchId };
}

export async function sameGitHubCandidatePatch(
  repository: GitHubGitRepository,
  before: string,
  after: string,
  base: string,
): Promise<boolean> {
  if (before === after) return true;
  if (![before, after, base].every((sha) => /^[a-f0-9]{40}$/.test(sha))) return false;
  const get = repositoryGet({
    ...repository,
    token: await acquireOperationToken(repository, "pr"),
    signal: AbortSignal.timeout(60_000),
  });
  const read = async (head: string) => {
    const comparison = await get(`/compare/${base}...${head}?per_page=1`);
    if (!Array.isArray(comparison.files) || comparison.files.length >= 300) return null;
    const files: string[] = [];
    for (const file of comparison.files) {
      if (typeof file.filename !== "string" || typeof file.patch !== "string") return null;
      const changes = file.patch
        .split("\n")
        .map((line: string) => line.replace(/^@@ -\d+(,\d+)? \+\d+(,\d+)? @@/, "@@ -$1 +$2 @@"));
      files.push(JSON.stringify([file.filename, file.previous_filename, file.status, changes]));
    }
    return files.sort().join("\n");
  };
  const [left, right] = await Promise.all([read(before), read(after)]);
  if (left === null || left !== right) return false;
  const [beforeTree, afterTree] = await Promise.all([readTree(get, before), readTree(get, after)]);
  const objects = (tree: typeof beforeTree) =>
    new Map(tree.map((entry) => [entry.path, `${entry.mode}:${entry.object}`]));
  const oldObjects = objects(beforeTree);
  const newObjects = objects(afterTree);
  for (const file of left.split("\n").filter(Boolean)) {
    const [path, , status] = JSON.parse(file) as [string, unknown, string];
    const oldObject = oldObjects.get(path);
    const newObject = newObjects.get(path);
    if (oldObject !== newObject || (status !== "removed" && oldObject === undefined)) return false;
  }
  return true;
}

export async function readGitHubChangedPathsAtHead(
  repository: GitHubGitRepository,
  base: string,
  head: string,
): Promise<string[]> {
  const get = repositoryGet({
    ...repository,
    token: await acquireOperationToken(repository, "pr"),
    signal: AbortSignal.timeout(60_000),
  });
  return (await compareChangedPaths(get, base, head, undefined, false)).paths;
}

export async function readGitHubCandidateRange(
  repository: GitHubGitRepository,
  head: string,
): Promise<{ head: string; base: string; commits: number }> {
  if (!/^[a-f0-9]{40}$/.test(head)) throw new Error("Invalid candidate head");
  const get = repositoryGet({
    ...repository,
    token: await acquireOperationToken(repository, "pr"),
    signal: AbortSignal.timeout(60_000),
  });
  const comparison = await get(`/compare/main...${head}?per_page=1`);
  const base = (comparison.merge_base_commit as { sha?: unknown } | undefined)?.sha;
  const commits = comparison.ahead_by;
  if (
    typeof base !== "string" ||
    !/^[a-f0-9]{40}$/.test(base) ||
    typeof commits !== "number" ||
    !Number.isSafeInteger(commits) ||
    commits < 0
  )
    throw new Error("GitHub returned an incomplete candidate range");
  return { head, base, commits };
}

export type CandidateTopology = {
  /** Whether `targetMain` is an ancestor of `head`. */
  rebasedOntoMain: boolean;
  /** Merge commits (commits with > 1 parent) on the branch above its merge-base with `main`. */
  mergeCommits: string[];
  /** Number of commits on the branch above its merge-base with `main`. */
  commits: number;
  /** Merge-base commit between `head` and `main`. */
  base: string;
};

export async function readGitHubCandidateTopology(
  repository: GitHubGitRepository,
  head: string,
  targetMain: string,
  signal?: AbortSignal,
): Promise<CandidateTopology | null> {
  const normalizedHead = head.toLowerCase();
  const normalizedMain = targetMain.toLowerCase();
  if (!/^[a-f0-9]{40}$/.test(normalizedHead) || !/^[a-f0-9]{40}$/.test(normalizedMain)) return null;
  const get = repositoryGet({
    ...repository,
    token: await acquireOperationToken(repository, "pr"),
    signal: signal ?? AbortSignal.timeout(60_000),
  });
  const first = await get(`/compare/main...${normalizedHead}?per_page=100&page=1`);
  const rawBase = (first.merge_base_commit as { sha?: unknown } | undefined)?.sha;
  const base = typeof rawBase === "string" ? rawBase.toLowerCase() : null;
  const rawCommits = typeof first.ahead_by === "number" ? first.ahead_by : first.total_commits;
  if (
    base === null ||
    !/^[a-f0-9]{40}$/.test(base) ||
    typeof rawCommits !== "number" ||
    !Number.isSafeInteger(rawCommits) ||
    rawCommits < 0
  )
    return null;
  const total =
    typeof first.total_commits === "number" && Number.isSafeInteger(first.total_commits)
      ? first.total_commits
      : rawCommits;
  const mergeCommits: string[] = [];
  let page = first;
  let seen = 0;
  for (let number = 1; number <= 3; number++) {
    if (number > 1)
      page = await get(`/compare/main...${normalizedHead}?per_page=100&page=${number}`);
    const entries = Array.isArray(page.commits)
      ? (page.commits as { sha?: unknown; parents?: unknown }[])
      : [];
    for (const entry of entries) {
      seen++;
      if (Array.isArray(entry.parents) && entry.parents.length > 1 && typeof entry.sha === "string")
        mergeCommits.push(entry.sha.toLowerCase());
    }
    if (entries.length < 100 || seen >= total) break;
  }
  let rebasedOntoMain: boolean;
  if (base === normalizedMain) {
    rebasedOntoMain = true;
  } else {
    const againstTarget = await get(`/compare/${normalizedMain}...${normalizedHead}?per_page=1`);
    if (againstTarget.status === "ahead" || againstTarget.status === "identical")
      rebasedOntoMain = true;
    else if (againstTarget.status === "behind" || againstTarget.status === "diverged")
      rebasedOntoMain = false;
    else return null;
  }
  return { rebasedOntoMain, mergeCommits, commits: rawCommits, base };
}

export function diffBytes(body: unknown): Buffer | null {
  if (typeof body === "string") return Buffer.from(body);
  return body instanceof Uint8Array ? Buffer.from(body) : null;
}
