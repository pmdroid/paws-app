import { expect, test } from "bun:test";
import { createFakePullRequestArtifacts, publishPullRequestArtifact } from "./pull-artifacts";
import type { GitHubClient } from "./types";

const commitOid = "c".repeat(40);

function setup() {
  const fake = createFakePullRequestArtifacts();
  const purposes: string[] = [];
  const tokens: string[] = [];
  const client: GitHubClient = {
    async request(request) {
      tokens.push(request.token);
      const answer = fake.respond(request);
      if (!answer) throw new Error(`unexpected request ${request.method} ${request.path}`);
      return answer;
    },
  };
  const publish = (body: string, signal?: AbortSignal) =>
    publishPullRequestArtifact({
      owner: "o",
      repo: "r",
      number: 7,
      name: "Paws Closeout",
      body,
      commitOid,
      client,
      tokenProvider: {
        mode: "token",
        async tokenFor(purpose) {
          purposes.push(purpose);
          return "pr-token";
        },
      },
      ...(signal ? { signal } : {}),
    });
  return { fake, purposes, tokens, publish };
}

test("creates the artifact with a pr token and returns its number and url", async () => {
  const { fake, purposes, tokens, publish } = setup();
  const created = await publish("# Report");
  expect(created).toEqual({
    number: 7,
    url: "https://github.com/o/r/pull/7/artifacts/Paws%20Closeout",
  });
  expect(fake.requests).toEqual([
    {
      method: "PUT",
      path: "/repos/o/r/pulls/7/artifacts/Paws%20Closeout",
      body: { type: "generic", body: "# Report", commit_oid: commitOid },
    },
  ]);
  expect(purposes).toEqual(["pr"]);
  expect(tokens).toEqual(["pr-token"]);
});

test("an update answered 200 returns the same number and url", async () => {
  const { fake, publish } = setup();
  await publish("first");
  const updated = await publish("second");
  expect(updated).toEqual({
    number: 7,
    url: "https://github.com/o/r/pull/7/artifacts/Paws%20Closeout",
  });
  expect(fake.artifacts.map((artifact) => artifact.body)).toEqual(["second"]);
});

test.each([403, 404, 422])(
  "status %p throws with the status and GitHub's message",
  async (status) => {
    const { fake, publish } = setup();
    fake.answer = { status, message: "Resource not accessible by integration" };
    const failure = publish("body");
    await expect(failure).rejects.toThrow(`GitHub answered ${status}`);
    await expect(failure).rejects.toThrow("Resource not accessible by integration");
    expect(fake.artifacts).toEqual([]);
  },
);

test("a success without html_url is not reported as published", async () => {
  const client: GitHubClient = { request: async () => ({ status: 201, body: {} }) };
  await expect(
    publishPullRequestArtifact({
      owner: "o",
      repo: "r",
      number: 7,
      name: "Paws Closeout",
      body: "",
      commitOid,
      client,
      tokenProvider: { mode: "token", tokenFor: async () => "t" },
    }),
  ).rejects.toThrow("GitHub answered 201");
});

test("an aborted signal stops the call before the request", async () => {
  const { fake, purposes, publish } = setup();
  const controller = new AbortController();
  controller.abort(new Error("stopped"));
  await expect(publish("body", controller.signal)).rejects.toThrow("stopped");
  expect(fake.requests).toEqual([]);
  expect(purposes).toEqual([]);
});
