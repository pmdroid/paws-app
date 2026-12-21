import { expect, test } from "bun:test";
import { readOpenPullOnBranch } from "./pull-head";
import { openPullRequest } from "./pulls";
import { ForeignPullError, type GitHubClient } from "./types";

const tokenProvider = { mode: "token", tokenFor: async () => "token" } as const;

function github(open: { number: number; sha: string }[]) {
  const calls: string[] = [];
  const client: GitHubClient = {
    request: async ({ method, path }) => {
      calls.push(`${method} ${path}`);
      if (method === "POST" && path.endsWith("/pulls"))
        return { status: 422, body: { message: "A pull request already exists" } };
      if (method === "GET" && path.includes("state=open"))
        return {
          status: 200,
          body: open.map((pull) => ({
            number: pull.number,
            state: "open",
            html_url: `https://github.com/acme/app/pull/${pull.number}`,
            head: { ref: "paws/paws-12", sha: pull.sha, repo: { full_name: "acme/app" } },
          })),
        };
      if (method === "PATCH") {
        const number = Number(path.split("/").at(-1));
        return {
          status: 200,
          body: { number, html_url: `https://github.com/acme/app/pull/${number}` },
        };
      }
      throw new Error(`Unexpected ${method} ${path}`);
    },
  };
  return { client, calls };
}

const open = (client: GitHubClient, ownPulls?: readonly number[]) =>
  openPullRequest({
    ...(ownPulls ? { ownPulls } : {}),
    issue: "PAWS-12",
    branchKey: "paws-12",
    closes: false,
    owner: "acme",
    repo: "app",
    title: "Newer work",
    evidence: "Closeout: accepted",
    client,
    tokenProvider,
  });

test("an open pull request on the branch that is not the item's own is refused, not rewritten", async () => {
  const fake = github([{ number: 10, sha: "older" }]);
  const refused = await open(fake.client, []).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(ForeignPullError);
  expect(refused).toMatchObject({ branch: "paws/paws-12", pullNumber: 10 });
  expect((refused as Error).message).toBe(
    "Branch paws/paws-12 already has open pull request #10 (https://github.com/acme/app/pull/10), which belongs to other work. Paws did not push to the branch or change the pull request.",
  );
  expect(fake.calls.filter((call) => call.startsWith("PATCH"))).toEqual([]);
});

test("the item's own open pull request is adopted and updated", async () => {
  const fake = github([{ number: 10, sha: "mine" }]);
  const pull = await open(fake.client, [10]);
  expect(pull.number).toBe(10);
  expect(fake.calls.at(-1)).toBe("PATCH /repos/acme/app/pulls/10");
});

test("without a list of the item's pull requests, the open one is adopted as before", async () => {
  const fake = github([{ number: 10, sha: "older" }]);
  expect((await open(fake.client)).number).toBe(10);
});

test("reading the open pull request on a branch gives its number, head and link", async () => {
  const fake = github([{ number: 10, sha: "ABC123" }]);
  const read = { client: fake.client, owner: "acme", repo: "app", tokenProvider };
  expect(await readOpenPullOnBranch({ ...read, branch: "paws/paws-12" })).toEqual({
    number: 10,
    head: "abc123",
    url: "https://github.com/acme/app/pull/10",
  });
  expect(fake.calls).toEqual([
    "GET /repos/acme/app/pulls?head=acme%3Apaws%2Fpaws-12&state=open&per_page=100",
  ]);
  expect(await readOpenPullOnBranch({ ...read, client: github([]).client, branch: "paws/x" })).toBe(
    null,
  );
});
