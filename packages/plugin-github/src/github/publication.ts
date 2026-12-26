import { BranchMovedError } from "../../../../src/plugins/bundled-host";
import { repoApiPath } from "./client";
import type { GitHubClient } from "./types";

export async function moveBranchToCandidate(input: {
  client: GitHubClient;
  owner: string;
  repo: string;
  branch: string;
  sha: string;
  expected: string | null;
  token: string;
  signal?: AbortSignal;
  fastForward?: boolean;
}): Promise<void> {
  const call = (method: "GET" | "POST" | "PATCH", suffix: string, body?: unknown) =>
    input.client.request({
      method,
      path: repoApiPath(input.owner, input.repo, suffix),
      token: input.token,
      signal: input.signal,
      ...(body === undefined ? {} : { body }),
    });
  const read = await call("GET", `/git/ref/heads/${input.branch}`);
  const tip = (read.body as { object?: { sha?: unknown } } | null)?.object?.sha;
  if (read.status === 200 && typeof tip === "string" && tip.toLowerCase() === input.sha) return;
  if (read.status !== 200 && read.status !== 404)
    throw new Error(`reading ${input.branch} failed with status ${read.status}`);
  if (read.status === 200) {
    const found = typeof tip === "string" ? tip.toLowerCase() : null;
    if (found !== input.expected) throw new BranchMovedError(input.branch, found);
  }
  const moved =
    read.status === 404
      ? await call("POST", "/git/refs", { ref: `refs/heads/${input.branch}`, sha: input.sha })
      : await call("PATCH", `/git/refs/heads/${input.branch}`, {
          sha: input.sha,
          force: !input.fastForward,
        });
  if (moved.status !== 200 && moved.status !== 201)
    throw new Error(
      `moving ${input.branch} to ${input.sha.slice(0, 7)} failed with status ${moved.status}`,
    );
}
