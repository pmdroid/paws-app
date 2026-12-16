import { expect, test } from "bun:test";
import { openPullRequest } from "./pulls";
import { ClosedPullAtHeadError, type GitHubClient } from "./types";

type Pull = { number: number; merged_at: string | null; head: { sha: string } };
const main = { ref: "main", repo: { full_name: "acme/app" } };

function github(closed: Pull[], stored?: Record<string, unknown>, status = 200) {
  const posts: unknown[] = [];
  const client: GitHubClient = {
    request: async ({ method, path, body }) => {
      if (method === "GET" && path.includes("state=closed"))
        return { status: 200, body: closed.map((pull) => ({ base: main, ...pull })) };
      if (method === "GET" && path.endsWith("/pulls/17")) return { status, body: stored };
      if (method === "PATCH") return { status: 200, body: { number: 17, html_url: "u" } };
      if (method === "POST" && path.endsWith("/pulls")) {
        posts.push(body);
        return { status: 201, body: { number: 9, html_url: "https://github.com/acme/app/pull/9" } };
      }
      throw new Error(`Unexpected ${method} ${path}`);
    },
  };
  return { client, posts, closed };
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

test("a closed pull request at another head, or a merged one, opens as before", async () => {
  const fake = github([
    { number: 18, merged_at: null, head: { sha: "old999" } },
    { number: 19, merged_at: "2026-11-27T17:00:00Z", head: { sha: "old999" } },
  ]);
  expect((await open(fake.client)).number).toBe(9);
  expect(fake.posts).toHaveLength(1);
});

const merged = { number: 17, merged_at: "2026-12-15T22:32:57Z", merge_commit_sha: "574112d" };
const at = (sha: string, base = main) => ({ ...merged, head: { sha }, base });

test("a pull request merged into main at the same head is not opened again", async () => {
  const listed = github([{ ...merged, number: 19, head: { sha: "abc123" } }]);
  await expect(open(listed.client)).rejects.toMatchObject({ pullNumber: 19 });
  for (const closed of [
    [],
    [{ number: 5, merged_at: null, head: { sha: "abc123" } }],
    listed.closed,
  ]) {
    const fake = github(closed, at("abc123", { ...main, repo: { full_name: "ACME/App" } }));
    const refused = open(fake.client, 17);
    await expect(refused).rejects.toMatchObject({ pullNumber: 17, mergeSha: "574112d" });
    expect([...listed.posts, ...fake.posts]).toHaveLength(0);
  }
});

test("the stored pull request decides only when it merged into main at this head", async () => {
  for (const stored of [at("old999"), at("abc123", { ...main, ref: "release" })])
    expect((await open(github([], stored).client, 17)).number).toBe(9);
  const head = { sha: "old999", ref: "paws/ACME-12" };
  const tracked = github([], { ...at("abc123"), merged_at: null, state: "open", head });
  expect((await open(tracked.client, 17)).number).toBe(17);
  const dropped = github([], { ...at("abc123"), merged_at: null, state: "closed" });
  await expect(open(dropped.client, 17)).rejects.toBeInstanceOf(ClosedPullAtHeadError);
  const unread = github([], at("abc123"), 503);
  await expect(open(unread.client, 17)).rejects.toThrow("503");
  expect([...tracked.posts, ...dropped.posts, ...unread.posts]).toHaveLength(0);
});
