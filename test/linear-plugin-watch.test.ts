import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
  builtinActs,
  compareLinearPaths,
  createFakeTracker,
  createLinearIssueProvider,
  parseAgentEvent,
  pluginActs,
  type LinearPathAct,
} from "../src/linear";
import type { IssueWebhookRequest } from "../src/plugins";

const NOW = Date.parse("2026-12-21T12:00:00.000Z");
const SECRET = "fake-linear-webhook-secret";

function provider() {
  return createLinearIssueProvider({
    tracker: createFakeTracker(),
    webhookSecret: async () => SECRET,
    connection: async () => ({ connected: true }),
    now: () => NOW,
  });
}

function signed(
  payload: Record<string, unknown>,
  deliveryId: string,
  secret = SECRET,
): IssueWebhookRequest {
  const body = JSON.stringify({ ...payload, webhookTimestamp: NOW });
  return {
    headers: {
      "content-type": "application/json",
      "linear-delivery": deliveryId,
      "linear-signature": createHmac("sha256", secret).update(body).digest("hex"),
    },
    body: new TextEncoder().encode(body),
    receivedAtMs: NOW,
  };
}

async function bothPaths(request: IssueWebhookRequest, status = 200) {
  const raw = new TextDecoder().decode(request.body);
  const event = parseAgentEvent(raw, request.headers["linear-delivery"]!, NOW);
  if (event === null) throw new Error("The fixture is not a Linear delivery");
  const result = await provider().webhook(request);
  return compareLinearPaths(builtinActs(event, status), pluginActs(result, event));
}

const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

function sessionEvent(action: string, extra: Record<string, unknown> = {}) {
  return {
    type: "AgentSessionEvent",
    action,
    organizationId: "org-1",
    createdAt: at(-1_000),
    agentSession: {
      id: "session-1",
      issue: { id: "issue-1", identifier: "PAS-1" },
      creatorId: "linear-user-1",
      createdAt: at(-1_000),
    },
    ...extra,
  };
}

function issueUpdate(data: Record<string, unknown>, updatedFrom: Record<string, unknown>) {
  return {
    type: "Issue",
    action: "update",
    organizationId: "org-1",
    createdAt: at(-1_000),
    actor: { id: "linear-user-2" },
    data: { id: "issue-1", identifier: "PAS-1", updatedAt: at(-1_000), ...data },
    updatedFrom,
  };
}

describe("watching the Linear plugin path", () => {
  test("an agent session created by a delegation starts work on both paths", async () => {
    const comparison = await bothPaths(signed(sessionEvent("created"), "delivery-created"));
    expect(comparison.builtin).toEqual([
      { kind: "start", issueId: "issue-1", key: "session:session-1:created" },
    ]);
    expect(comparison.differences).toEqual([]);
    expect(comparison.matches).toBe(true);
  });

  test("a prompt goes to the agent session on both paths", async () => {
    const comparison = await bothPaths(
      signed(
        sessionEvent("prompted", {
          agentActivity: { id: "activity-1", content: { type: "prompt", body: "Also add tests" } },
        }),
        "delivery-prompt",
      ),
    );
    expect(comparison.builtin).toEqual([{ kind: "session_input", sessionId: "session-1" }]);
    expect(comparison.matches).toBe(true);
  });

  test("a stop in the agent session goes to the session on both paths", async () => {
    const comparison = await bothPaths(
      signed(
        sessionEvent("prompted", {
          agentActivity: {
            id: "activity-2",
            signal: "stop",
            content: { type: "prompt", body: "" },
          },
        }),
        "delivery-stop",
      ),
    );
    expect(comparison.builtin).toEqual([{ kind: "session_input", sessionId: "session-1" }]);
    expect(comparison.matches).toBe(true);
  });

  test("a plain issue update is a change on both paths", async () => {
    const comparison = await bothPaths(
      signed(issueUpdate({ title: "Renamed" }, { title: "Before" }), "delivery-change"),
    );
    expect(comparison.builtin).toEqual([{ kind: "change", issueId: "issue-1" }]);
    expect(comparison.matches).toBe(true);
  });

  for (const [stateType, outcome, field] of [
    ["completed", "completed", "completedAt"],
    ["canceled", "cancelled", "canceledAt"],
  ] as const)
    test(`an issue moved to ${stateType} closes on both paths, and only the old path also reconciles it`, async () => {
      const comparison = await bothPaths(
        signed(
          issueUpdate(
            { stateId: "state-closed", state: { type: stateType }, [field]: at(-2_000) },
            { stateId: "state-before" },
          ),
          `delivery-${stateType}`,
        ),
      );
      expect(comparison.plugin).toEqual([{ kind: "close", issueId: "issue-1", outcome }]);
      expect(comparison.builtin).toEqual([
        { kind: "close", issueId: "issue-1", outcome },
        { kind: "change", issueId: "issue-1" },
      ]);
      expect(comparison.matches).toBe(false);
      expect(comparison.differences).toEqual([
        "The old path treated issue issue-1 as changed; the plugin path would not.",
      ]);
    });

  test("a comment acts on neither path", async () => {
    const comparison = await bothPaths(
      signed(
        {
          type: "Comment",
          action: "create",
          organizationId: "org-1",
          createdAt: at(-1_000),
          actor: { id: "linear-user-2" },
          data: {
            id: "comment-1",
            body: "Looks good",
            issueId: "issue-1",
            userId: "linear-user-2",
            createdAt: at(-1_000),
            updatedAt: at(-1_000),
          },
        },
        "delivery-comment",
      ),
    );
    expect(comparison).toEqual({ builtin: [], plugin: [], matches: true, differences: [] });
  });

  test("an unrelated delivery type acts on neither path", async () => {
    const comparison = await bothPaths(
      signed(
        {
          type: "Project",
          action: "update",
          organizationId: "org-1",
          data: { id: "project-1", name: "Paws" },
        },
        "delivery-project",
      ),
    );
    expect(comparison).toEqual({ builtin: [], plugin: [], matches: true, differences: [] });
  });

  test("a bad signature is refused on both paths, whatever each calls the reason", async () => {
    const comparison = await bothPaths(
      signed(sessionEvent("created"), "delivery-forged", "not-the-secret"),
      401,
    );
    expect(comparison.builtin).toEqual([{ kind: "refused", reason: "status 401" }]);
    expect(comparison.plugin).toEqual([{ kind: "refused", reason: "bad_signature" }]);
    expect(comparison.matches).toBe(true);
  });

  test("a new issue is reconciled by the old path only", async () => {
    const comparison = await bothPaths(
      signed(
        {
          type: "Issue",
          action: "create",
          organizationId: "org-1",
          actor: { id: "linear-user-2" },
          data: { id: "issue-2", identifier: "PAS-2", createdAt: at(-1_000) },
        },
        "delivery-issue-create",
      ),
    );
    expect(comparison.differences).toEqual([
      "The old path treated issue issue-2 as changed; the plugin path would not.",
    ]);
  });

  test("a start that only one path makes is reported", () => {
    const start: LinearPathAct = {
      kind: "start",
      issueId: "issue-1",
      key: "session:session-1:created",
    };
    const comparison = compareLinearPaths([start], []);
    expect(comparison.matches).toBe(false);
    expect(comparison.differences).toEqual([
      "The old path started Paws work for issue issue-1 (session:session-1:created); the plugin path would not.",
    ]);
    expect(compareLinearPaths([], [start]).differences).toEqual([
      "The plugin path would have started Paws work for issue issue-1 (session:session-1:created); the old path did not.",
    ]);
  });

  test("acts compare as an unordered list that counts repeats", () => {
    const change: LinearPathAct = { kind: "change", issueId: "issue-1" };
    const input: LinearPathAct = { kind: "session_input", sessionId: "session-1" };
    expect(compareLinearPaths([change, input], [input, change]).matches).toBe(true);
    expect(compareLinearPaths([change, change], [change]).differences).toEqual([
      "The old path treated issue issue-1 as changed; the plugin path would not.",
    ]);
  });
});

test("the Linear plugin offers only open child IDs in tracker order", async () => {
  const tracker = createFakeTracker([
    {
      linearIssueId: "parent",
      identifier: "A-1",
      title: "Parent",
      description: null,
      subIssues: ["started", "completed", "duplicate", "canceled", "unstarted"].map(
        (stateType, i) => ({
          linearIssueId: String(i),
          identifier: "A-" + (i + 2),
          title: "Child",
          stateType,
        }),
      ),
    },
  ]);
  const source = createLinearIssueProvider({
    tracker,
    webhookSecret: async () => SECRET,
    connection: async () => ({ connected: true }),
    now: () => NOW,
  });
  expect((await source.load("parent"))?.openChildIds).toEqual(["0", "4"]);
});
