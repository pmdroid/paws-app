import { expect, test } from "bun:test";
import type { CreatedLinearSession } from "../packages/plugin-linear/src/linear/start-session";
import { createSessionStarter, type LinearClient } from "../packages/plugin-linear/src/linear";

const commentId = "bac3f259-220f-4671-a193-42c764c92f23";

function session() {
  return {
    id: "session",
    url: "https://linear.app/team/issue/ENG-1/example",
    createdAt: "2026-10-11T12:00:00.000Z",
    updatedAt: "2026-10-11T12:00:01.000Z",
    creator: { id: "human" },
    appUser: { id: "app", organization: { id: "org" } },
    issue: { id: "issue", identifier: "ENG-1", title: "Explain the screenshot" },
    sourceComment: { id: commentId, body: "Which option is accessible?" },
    comment: { id: "generated-thread", body: "" },
  };
}

function setup(returned: unknown = session()) {
  const calls: { query: string; variables: unknown; signal: AbortSignal | undefined }[] = [];
  const received: CreatedLinearSession[] = [];
  const client: LinearClient = {
    async query(query, variables, request) {
      calls.push({ query, variables, signal: request?.signal });
      const operation = query.includes("agentSessionCreateOnComment")
        ? "agentSessionCreateOnComment"
        : "agentSessionCreateOnIssue";
      return { [operation]: { success: true, agentSession: returned } };
    },
  };
  const start = createSessionStarter({
    client,
    appUserId: "app",
    organizationId: "org",
    async receive(created) {
      received.push(created);
    },
  });
  return { start, calls, received };
}

test("explicit issue creation reports the session and links Linear to its Paws conversation", async () => {
  const env = setup();
  const signal = new AbortController().signal;
  expect(
    await env.start({ kind: "issue", id: "ENG-1" }, "http://127.0.0.1:8787/dashboard/", signal),
  ).toEqual({ id: "session", url: "https://linear.app/team/issue/ENG-1/example" });
  expect(env.calls[0]?.variables).toEqual({
    input: {
      issueId: "ENG-1",
      externalUrls: [{ label: "Paws", url: "http://127.0.0.1:8787/dashboard/" }],
    },
  });
  expect(env.calls[0]?.signal).toBe(signal);
  expect(env.calls[1]?.query).toContain("agentSessionUpdate");
  expect(env.calls[1]?.variables).toEqual({
    id: "session",
    input: {
      externalUrls: [{ label: "Paws", url: "http://127.0.0.1:8787/dashboard/issues/ENG-1" }],
    },
  });
  expect(env.received).toEqual([
    {
      sessionId: "session",
      issueId: "issue",
      key: "ENG-1",
      actorId: "human",
      createdAtMs: Date.parse("2026-10-11T12:00:00.000Z"),
    },
  ]);
});

test("comment creation starts on the selected comment", async () => {
  const env = setup();
  await env.start({ kind: "comment", id: commentId }, "http://localhost/dashboard/");
  expect(env.calls[0]?.query).toContain("$input: AgentSessionCreateOnComment!");
  expect(env.calls[0]?.variables).toMatchObject({ input: { commentId } });
  expect(env.received).toHaveLength(1);
});

test("the plugin rejects another app, organization, issue or thread before linking or dispatch", async () => {
  for (const returned of [
    { ...session(), appUser: { ...session().appUser, id: "other" } },
    { ...session(), appUser: { id: "app", organization: { id: "other" } } },
    { ...session(), issue: { id: "other", identifier: "ENG-2" } },
    { ...session(), issue: null },
    { ...session(), sourceComment: null },
  ]) {
    const env = setup(returned);
    await expect(
      env.start(
        returned.sourceComment === null
          ? { kind: "comment", id: commentId }
          : { kind: "issue", id: "ENG-1" },
        "http://localhost/dashboard/",
      ),
    ).rejects.toThrow();
    expect(env.calls).toHaveLength(1);
    expect(env.received).toEqual([]);
  }
});
