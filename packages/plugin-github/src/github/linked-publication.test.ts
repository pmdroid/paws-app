import { expect, test } from "bun:test";
import { pushBranch } from "./pulls";
import type { GitHubClient } from "./types";

const tokenProvider = { mode: "token" as const, tokenFor: async () => "synthetic-token" };
const BRANCH = "feature/shelves";

test("a stored candidate moves a linked branch without forcing it", async () => {
  const patches: unknown[] = [];
  const client: GitHubClient = {
    async request(request) {
      if (request.method === "GET")
        return { status: 200, body: { object: { sha: "a".repeat(40) } } };
      patches.push({ path: request.path, body: request.body });
      return { status: 200, body: {} };
    },
  };
  const pushed = await pushBranch({
    worktree: "/nonexistent",
    candidate: "b".repeat(40),
    expected: "a".repeat(40),
    issue: "ENG-7",
    branch: BRANCH,
    owner: "acme",
    repo: "repo",
    tokenProvider,
    client,
  });
  expect(pushed.branch).toBe(BRANCH);
  expect(patches).toEqual([
    {
      path: `/repos/acme/repo/git/refs/heads/${BRANCH}`,
      body: { sha: "b".repeat(40), force: false },
    },
  ]);
});
