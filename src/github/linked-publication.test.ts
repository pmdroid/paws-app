import { afterEach, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { publishAccepted, pushBranch } from "./pulls";
import { ClosedPullAtHeadError, MergedPullAtHeadError, type GitHubClient } from "./types";

const exec = promisify(execFile);
const roots: string[] = [];
const tokenProvider = { mode: "token" as const, tokenFor: async () => "synthetic-token" };
const BRANCH = "feature/shelves";

type GitHubRequest = Parameters<GitHubClient["request"]>[0];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(state = "open", merged = false) {
  const root = await mkdtemp(path.join(tmpdir(), "paws-linked-publication-"));
  roots.push(root);
  const worktree = path.join(root, "candidate");
  const remote = path.join(root, "remote.git");
  await exec("git", ["init", "--bare", "--initial-branch=main", remote]);
  await exec("git", ["init", "--initial-branch=main", worktree]);
  const git = async (cwd: string, ...args: string[]) =>
    (await exec("git", args, { cwd })).stdout.trim();
  await git(worktree, "config", "user.name", "Synthetic User");
  await git(worktree, "config", "user.email", "synthetic@example.invalid");
  await writeFile(path.join(worktree, "file"), "base\n");
  await git(worktree, "add", ".");
  await git(worktree, "commit", "-m", "base");
  await git(worktree, "push", remote, "main", `HEAD:refs/heads/${BRANCH}`);
  const linkedHead = await git(worktree, "rev-parse", "HEAD");
  await writeFile(path.join(worktree, "file"), "candidate\n");
  await git(worktree, "commit", "-am", "candidate");
  const candidate = await git(worktree, "rev-parse", "HEAD");
  const merge = merged
    ? { merged, merge_commit_sha: "m".repeat(40), head: { sha: candidate } }
    : {};
  const requests: GitHubRequest[] = [];
  const client: GitHubClient = {
    async request(request) {
      requests.push(request);
      if (request.method === "GET" && request.path.endsWith("/pulls/7"))
        return {
          status: 200,
          body: {
            state,
            html_url: "https://github.com/acme/repo/pull/7",
            body: "Rita's text",
            ...merge,
          },
        };
      if (request.method === "GET" && request.path.includes("/issues/7/comments"))
        return { status: 200, body: [] };
      if (request.method === "POST" && request.path.endsWith("/issues/7/comments"))
        return { status: 201, body: { id: 1 } };
      throw new Error(`unexpected ${request.method} ${request.path}`);
    },
  };
  const tip = () => git(remote, "rev-parse", `refs/heads/${BRANCH}`);
  const publish = () =>
    publishAccepted({
      accepted: true,
      evidence: "Closeout: accepted",
      worktree,
      expected: linkedHead,
      issue: "ENG-7",
      branch: BRANCH,
      linkedPull: 7,
      owner: "acme",
      repo: "repo",
      title: "Paws title",
      description: "Paws summary",
      remoteUrl: remote,
      tokenProvider,
      client,
    });
  return { worktree, git, requests, tip, linkedHead, publish };
}

test("publishing a linked pull request pushes its branch and comments instead of opening one", async () => {
  const f = await fixture();
  const published = await f.publish();
  const head = await f.git(f.worktree, "rev-parse", "HEAD");
  expect(published).toMatchObject({
    published: true,
    branch: BRANCH,
    head,
    pull: { number: 7, url: "https://github.com/acme/repo/pull/7", body: "Rita's text" },
  });
  expect(await f.tip()).toBe(head);
  const writes = f.requests.filter((request) => request.method !== "GET");
  expect(writes.map((request) => `${request.method} ${request.path}`)).toEqual([
    "POST /repos/acme/repo/issues/7/comments",
  ]);
  expect((writes[0]!.body as { body: string }).body).toContain("Paws summary");
  expect((writes[0]!.body as { body: string }).body).toContain(`paws:published:${head}`);
});

test("a closed linked pull request is not pushed to", async () => {
  const f = await fixture("closed");
  await expect(f.publish()).rejects.toBeInstanceOf(ClosedPullAtHeadError);
  expect(await f.tip()).toBe(f.linkedHead);
});

test("a linked pull request merged at the candidate head reports the merge", async () => {
  const f = await fixture("closed", true);
  const refused = await f.publish().catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(MergedPullAtHeadError);
  expect(refused).toMatchObject({ pullNumber: 7, mergeSha: "m".repeat(40) });
  expect(await f.tip()).toBe(f.linkedHead);
});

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
