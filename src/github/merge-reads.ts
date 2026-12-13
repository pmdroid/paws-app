import { acquireOperationToken } from "./auth/provider";
import { gitHubCommitPatchIds } from "./candidate-reads";
import { repositoryGet, type RepositoryGet } from "./compare";
import type { GitHubGitRepository } from "./git-reader";
import { readBranchTip } from "./pull-head";

type Read = GitHubGitRepository & { signal?: AbortSignal };

export async function readMainOnGitHub(repository: Read): Promise<string> {
  const main = await readBranchTip({ ...repository, branch: "main" });
  if (main === null) throw new Error("GitHub has no main branch");
  return main;
}

async function reader(repository: Read): Promise<RepositoryGet> {
  return repositoryGet({ ...repository, token: await acquireOperationToken(repository, "pr") });
}

export async function compareOnGitHub(
  repository: Read,
  base: string,
  head: string,
): Promise<{ mergeBase: string; contains: boolean }> {
  const body = await (await reader(repository))(`/compare/${base}...${head}?per_page=1`);
  const sha = (body.merge_base_commit as { sha?: unknown } | undefined)?.sha;
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/i.test(sha))
    throw new Error(`GitHub could not compare ${base.slice(0, 7)} with ${head.slice(0, 7)}`);
  return {
    mergeBase: sha.toLowerCase(),
    contains: body.status === "ahead" || body.status === "identical",
  };
}

async function rangeCommits(get: RepositoryGet, base: string, head: string): Promise<string[]> {
  const shas: string[] = [];
  for (let page = 1; ; page++) {
    const body = await get(`/compare/${base}...${head}?per_page=100&page=${page}`);
    const commits: unknown[] = Array.isArray(body.commits) ? body.commits : [];
    for (const commit of commits) {
      const sha = (commit as { sha?: unknown } | null)?.sha;
      if (typeof sha === "string") shas.push(sha.toLowerCase());
    }
    if (commits.length < 100) return shas;
  }
}

export async function sameRangePatchesOnGitHub(
  repository: Read,
  before: { from: string; to: string },
  after: { from: string; to: string },
): Promise<boolean> {
  const get = await reader(repository);
  const [old, rebased] = await Promise.all([
    rangeCommits(get, before.from, before.to),
    rangeCommits(get, after.from, after.to),
  ]);
  if (old.length !== rebased.length) return false;
  const [left, right] = await Promise.all([
    gitHubCommitPatchIds(repository, old, repository.signal),
    gitHubCommitPatchIds(repository, rebased, repository.signal),
  ]);
  return (
    left.length === old.length &&
    right.length === rebased.length &&
    left.every((id, index) => id === right[index])
  );
}
