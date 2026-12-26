import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { acquireOperationToken } from "./auth/provider";
import { repoApiPath } from "./client";
import { repositoryGet, type GitHubGitRepository, type RepositoryGet } from "./compare";
import { gitEnv } from "../../../../src/plugins/bundled-host";
import { readBranchTip } from "./pull-head";

type Read = GitHubGitRepository & { signal?: AbortSignal };

export async function readMainOnGitHub(repository: Read, branch = "main"): Promise<string> {
  const main = await readBranchTip({ ...repository, branch });
  if (main === null) throw new Error(`GitHub has no ${branch} branch`);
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
  const mergeBase = sha.toLowerCase();
  return { mergeBase, contains: mergeBase === base.toLowerCase() };
}

async function rangePatchId(repository: Read, token: string, from: string, to: string) {
  const diff = await repository.client.request({
    method: "GET",
    path: repoApiPath(repository.owner, repository.repo, `/compare/${from}...${to}`),
    token,
    signal: repository.signal,
    accept: "diff",
  });
  const body = diffBytes(diff.body);
  if (diff.status !== 200 || body === null)
    throw new Error(`GitHub could not diff ${from.slice(0, 7)} with ${to.slice(0, 7)}`);
  const running = promisify(execFile)("git", ["patch-id", "--stable"], {
    env: gitEnv(),
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
  });
  running.child.stdin?.on("error", () => {}).end(body);
  return (await running).stdout.split(" ")[0] ?? "";
}

export async function sameRangePatchesOnGitHub(
  repository: Read,
  before: { from: string; to: string },
  after: { from: string; to: string },
): Promise<boolean> {
  const token = await acquireOperationToken(repository, "pr");
  const [left, right] = await Promise.all([
    rangePatchId(repository, token, before.from, before.to),
    rangePatchId(repository, token, after.from, after.to),
  ]);
  return left === right;
}

function diffBytes(body: unknown): Buffer | null {
  if (typeof body === "string") return Buffer.from(body);
  return body instanceof Uint8Array ? Buffer.from(body) : null;
}
