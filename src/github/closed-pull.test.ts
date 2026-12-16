import { expect, test } from "bun:test";
import { openPullRequest } from "./pulls";
import { ClosedPullAtHeadError, MergedPullAtHeadError, type GitHubClient } from "./types";

type Pull = { number: number; merged_at: string | null; head: { sha: string } };

function github(closed: Pull[], stored?: Pull & { merge_commit_sha?: string }) {
  const posts: unknown[] = [];
  const client: GitHubClient = {
    request: async ({ method, path, body }) => {
      if (method === "GET" && path.includes("state=closed")) return { status: 200, body: closed };
      if (method === "GET" && stored && path.endsWith(`/pulls/${stored.number}`))
        return { status: 200, body: stored };
      if (method === "POST" && path.endsWith("/pulls")) {
        posts.push(body);
        return { status: 201, body: { number: 9, html_url: "https://github.com/acme/app/pull/9" } };
      }
      throw new Error(`Unexpected ${method} ${path}`);
    },
  };
  return { client, posts };
}

const open = (client: GitHubClient, storedPull?: number) =>
  openPullRequest({
    ...(storedPull ? { storedPull } : {}),
    issue: "ACME-12",
    owner: "acme",
    repo: "app",
    evidence: "Closeout: accepted",
    head: "abc123",
    client,
    tokenProvider: { mode: "token", tokenFor: async () => "token" },
  });

test("a pull request a person closed unmerged at the same head is not opened again", async () => {
  const fake = github([{ number: 18, merged_at: null, head: { sha: "abc123" } }]);
  const refused = await open(fake.client).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(ClosedPullAtHeadError);
  expect((refused as ClosedPullAtHeadError).pullNumber).toBe(18);
  expect(fake.posts).toHaveLength(0);
});

test("a closed pull request at another head, or one merged at another head, opens as before", async () => {
  const fake = github([
    { number: 18, merged_at: null, head: { sha: "old999" } },
    { number: 19, merged_at: "2026-11-27T17:00:00Z", head: { sha: "old999" } },
  ]);
  expect((await open(fake.client)).number).toBe(9);
  expect(fake.posts).toHaveLength(1);
});

test("no pull request on the branch opens one as before", async () => {
  const fake = github([]);
  expect((await open(fake.client)).number).toBe(9);
  expect(fake.posts).toHaveLength(1);
});

test("a pull request merged at the same head is not opened again", async () => {
  const fake = github([
    { number: 18, merged_at: null, head: { sha: "abc123" } },
    { number: 19, merged_at: "2026-11-27T17:00:00Z", head: { sha: "abc123" } },
  ]);
  const refused = await open(fake.client).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(MergedPullAtHeadError);
  expect((refused as MergedPullAtHeadError).pullNumber).toBe(19);
  expect(fake.posts).toHaveLength(0);
});

test("the stored pull request merged at the head before the closed list shows it is not opened again", async () => {
  const merged = { number: 17, merged_at: "2026-12-15T22:32:57Z", merge_commit_sha: "574112d" };
  const fake = github([], { ...merged, head: { sha: "abc123" } });
  const refused = await open(fake.client, 17).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(MergedPullAtHeadError);
  expect(refused).toMatchObject({ pullNumber: 17, mergeSha: "574112d" });
  expect(fake.posts).toHaveLength(0);
  const older = github([], { ...merged, head: { sha: "old999" } });
  expect((await open(older.client, 17)).number).toBe(9);
});
