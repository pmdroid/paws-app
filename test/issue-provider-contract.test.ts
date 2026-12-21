import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
  createFakeTracker,
  LinearEntityNotFoundError,
  type EpicSnapshot,
  type IntakePollSource,
  type IntakeSighting,
  type PolledIssue,
  type PolledSession,
  createLinearIssueProvider,
} from "../src/linear";
// Temporary deep import until src/linear/index.ts exports the Linear issue provider.
import {
  createFakeIssueProvider,
  runIssueProviderContract,
  type IssueProviderContractCheck,
  type IssueProviderContractFixture,
  type IssueWebhookRequest,
} from "../src/plugins";

const NOW = Date.parse("2026-12-21T12:00:00.000Z");
const SECRET = "fake-linear-webhook-secret";

function expectAllOk(checks: readonly IssueProviderContractCheck[]) {
  const failing = checks
    .filter((check) => !check.ok)
    .map((check) => `${check.name}: ${check.detail ?? "failed"}`);
  expect(failing).toEqual([]);
  expect(checks.length).toBeGreaterThan(0);
}

function tamper(request: IssueWebhookRequest): IssueWebhookRequest {
  const body = new TextDecoder().decode(request.body).replace("}", ',"tampered":true}');
  return { ...request, body: new TextEncoder().encode(body) };
}

describe("the issue provider contract", () => {
  test("the synthetic provider passes", async () => {
    const provider = createFakeIssueProvider({ instance: "fake", now: () => NOW });
    provider.addIssue({ externalId: "issue-1", key: "FAKE-1", title: "Add widgets" });
    provider.users.set("user-1", { id: "user-1", name: "Sam", email: null });
    provider.blockers.set("issue-1", ["issue-0"]);
    const event = provider.record({
      externalId: "issue-1",
      event: "start_requested",
      actorId: "user-1",
    });
    const fixture: IssueProviderContractFixture = {
      provider,
      instance: "fake",
      issue: { externalId: "issue-1", key: "FAKE-1" },
      missingExternalId: "issue-missing",
      actor: { id: "user-1" },
      signedWebhook: () => provider.deliver([event], { deliveryId: "delivery-1", at: NOW }).raw,
      tamperedWebhook: () =>
        tamper(provider.deliver([event], { deliveryId: "delivery-1", at: NOW }).raw),
      staleWebhook: () =>
        provider.deliver([event], { deliveryId: "delivery-2", at: NOW - 5 * 60_000 }).raw,
      async readStatus(externalId) {
        return (
          provider.statuses.findLast((entry) => entry.externalId === externalId)?.status ?? null
        );
      },
    };
    expectAllOk(await runIssueProviderContract(fixture));
  });

  test("the Linear shim passes", async () => {
    const linear = linearFixture();
    linear.sessions.push({
      id: "session-poll",
      issueId: "issue-1",
      createdAtMs: NOW - 10 * 60_000,
      updatedAtMs: NOW - 10 * 60_000,
    });
    linear.issues.push({
      id: "issue-1",
      identifier: "PAS-1",
      updatedAtMs: NOW - 5 * 60_000,
      labeled: false,
      delegated: true,
    });
    const fixture: IssueProviderContractFixture = {
      provider: linear.provider,
      instance: "linear",
      issue: { externalId: "issue-1", key: "PAS-1" },
      missingExternalId: "issue-missing",
      actor: { id: "linear-user-1" },
      signedWebhook: () => signed(sessionCreated(), "delivery-1"),
      tamperedWebhook: () => tamper(signed(sessionCreated(), "delivery-1")),
      staleWebhook: () =>
        signed({ ...sessionCreated(), webhookTimestamp: NOW - 5 * 60_000 }, "delivery-2"),
      // No readStatus: Linear has no "in review" state type, so in_review is set as started and
      // can't be read back as in_review. The status mapping is checked below instead.
    };
    expectAllOk(await runIssueProviderContract(fixture));
    expect(linear.tracker.statuses.map((entry) => entry.stateType)).toEqual([
      "started",
      "started",
      "completed",
    ]);
  });
});

describe("the Linear issue provider", () => {
  test("a session created delivery is a start request from its creator", async () => {
    const { provider } = linearFixture();
    const result = await provider.webhook(signed(sessionCreated(), "delivery-1"));
    expect(result).toEqual({
      verified: true,
      deliveryId: "delivery-1",
      events: [
        {
          instance: "linear",
          eventId: "session:session-1:created",
          externalId: "issue-1",
          key: "PAS-1",
          event: "start_requested",
          actor: { id: "linear-user-1" },
          occurredAtMs: NOW - 1_000,
        },
      ],
    });
  });

  test("a delivery with no delivery id is refused", async () => {
    const { provider } = linearFixture();
    const request = signed(sessionCreated(), "delivery-1");
    const { "linear-delivery": _dropped, ...headers } = request.headers;
    expect(await provider.webhook({ ...request, headers })).toEqual({
      verified: false,
      reason: "bad_payload",
    });
  });

  test("a delivery is refused without a webhook secret", async () => {
    const provider = createLinearIssueProvider({
      tracker: createFakeTracker(),
      webhookSecret: async () => null,
      connection: async () => ({ connected: true }),
      now: () => NOW,
    });
    expect(await provider.webhook(signed(sessionCreated(), "delivery-1"))).toEqual({
      verified: false,
      reason: "missing_secret",
    });
  });

  for (const [stateType, outcome, field] of [
    ["completed", "completed", "completedAt"],
    ["canceled", "cancelled", "canceledAt"],
  ] as const)
    test(`an issue moved to a ${stateType} state is closed as ${outcome}`, async () => {
      const { provider } = linearFixture();
      const closedAt = new Date(NOW - 2_000).toISOString();
      const result = await provider.webhook(
        signed(
          issueUpdate({
            data: {
              id: "issue-1",
              identifier: "PAS-1",
              state: { type: stateType },
              [field]: closedAt,
              updatedAt: closedAt,
            },
            updatedFrom: { stateId: "state-before" },
          }),
          "delivery-close",
        ),
      );
      expect(result).toEqual({
        verified: true,
        deliveryId: "delivery-close",
        events: [
          {
            instance: "linear",
            eventId: `issue:issue-1:closed:${NOW - 2_000}`,
            externalId: "issue-1",
            key: "PAS-1",
            event: "issue_closed",
            actor: { id: "linear-user-2" },
            occurredAtMs: NOW - 2_000,
            outcome,
          },
        ],
      });
    });

  test("any other issue update is a change", async () => {
    const { provider } = linearFixture();
    const updatedAt = new Date(NOW - 3_000).toISOString();
    const result = await provider.webhook(
      signed(
        issueUpdate({
          data: { id: "issue-1", identifier: "PAS-1", title: "Renamed", updatedAt },
          updatedFrom: { title: "Before" },
        }),
        "delivery-change",
      ),
    );
    expect(result).toEqual({
      verified: true,
      deliveryId: "delivery-change",
      events: [
        {
          instance: "linear",
          eventId: "delivery:delivery-change",
          externalId: "issue-1",
          key: "PAS-1",
          event: "issue_changed",
          actor: { id: "linear-user-2" },
          occurredAtMs: NOW - 3_000,
        },
      ],
    });
  });

  test("comments and prompts are verified but carry no events", async () => {
    const { provider } = linearFixture();
    const comment = await provider.webhook(
      signed(
        {
          type: "Comment",
          action: "create",
          organizationId: "org-1",
          createdAt: new Date(NOW - 1_000).toISOString(),
          actor: { id: "linear-user-2" },
          data: {
            id: "comment-1",
            body: "Looks good",
            issueId: "issue-1",
            userId: "linear-user-2",
            createdAt: new Date(NOW - 1_000).toISOString(),
            updatedAt: new Date(NOW - 1_000).toISOString(),
          },
          webhookTimestamp: NOW,
        },
        "delivery-comment",
      ),
    );
    expect(comment).toEqual({ verified: true, deliveryId: "delivery-comment", events: [] });
    const prompt = await provider.webhook(
      signed(
        {
          type: "AgentSessionEvent",
          action: "prompted",
          organizationId: "org-1",
          agentSession: { id: "session-1", issue: { id: "issue-1", identifier: "PAS-1" } },
          agentActivity: { id: "activity-1", content: { type: "prompt", body: "Also add tests" } },
          webhookTimestamp: NOW,
        },
        "delivery-prompt",
      ),
    );
    expect(prompt).toEqual({ verified: true, deliveryId: "delivery-prompt", events: [] });
  });

  test("statuses map to Linear state types", async () => {
    const { provider, tracker } = linearFixture();
    await provider.setStatus("issue-1", "in_review");
    await provider.setStatus("issue-1", "cancelled");
    await provider.setStatus("issue-1", "done");
    expect(tracker.statuses).toEqual([
      { linearIssueId: "issue-1", stateType: "started" },
      { linearIssueId: "issue-1", stateType: "canceled" },
      { linearIssueId: "issue-1", stateType: "completed" },
    ]);
  });

  test("load of a missing issue is null and other read failures throw", async () => {
    const { provider } = linearFixture();
    expect(await provider.load("issue-missing")).toBeNull();
    const failing = createLinearIssueProvider({
      tracker: {
        ...createFakeTracker(),
        loadEpic: async () => {
          throw new Error("Linear is down");
        },
      },
      webhookSecret: async () => SECRET,
      connection: async () => ({ connected: true }),
    });
    await expect(failing.load("issue-1")).rejects.toThrow("Linear is down");
  });

  test("dependencies are the issue's blockers only", async () => {
    const { provider, tracker } = linearFixture();
    tracker.deps.set("issue-1", [
      { blockerLinearIssueId: "issue-0", blockedLinearIssueId: "issue-1" },
      { blockerLinearIssueId: "issue-0", blockedLinearIssueId: "issue-1" },
      { blockerLinearIssueId: "issue-1", blockedLinearIssueId: "issue-2" },
    ]);
    expect(await provider.dependencies!("issue-1")).toEqual(["issue-0"]);
  });

  test("posting a session link twice updates one attachment", async () => {
    const { provider, tracker } = linearFixture();
    const link = { url: "https://paws.example.test/sessions/1", title: "Paws session" };
    await provider.postSessionLink("issue-1", link);
    await provider.postSessionLink("issue-1", link);
    expect(tracker.attachments).toHaveLength(1);
    expect(tracker.attachments[0]).toMatchObject({
      issueId: "issue-1",
      title: "Paws session",
      url: link.url,
    });
    expect(tracker.attachments[0]!.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  test("a polled closed issue is closed and ended sessions are skipped", async () => {
    const linear = linearFixture();
    linear.sessions.push({
      id: "session-ended",
      issueId: "issue-1",
      createdAtMs: NOW - 20 * 60_000,
      updatedAtMs: NOW - 20 * 60_000,
      endedAtMs: NOW - 19 * 60_000,
    });
    linear.issues.push({
      id: "issue-1",
      identifier: "PAS-1",
      updatedAtMs: NOW - 4 * 60_000,
      labeled: false,
      delegated: true,
      closed: { stateType: "canceled", closedAtMs: NOW - 4 * 60_000 },
    });
    const result = await linear.provider.poll(null);
    expect(result.events).toEqual([
      {
        instance: "linear",
        eventId: `issue:issue-1:closed:${NOW - 4 * 60_000}`,
        externalId: "issue-1",
        key: "PAS-1",
        event: "issue_closed",
        actor: null,
        occurredAtMs: NOW - 4 * 60_000,
        outcome: "cancelled",
      },
    ]);
    expect(result.cursor).toBe(String(NOW - 4 * 60_000));
  });
});

const ISSUE: EpicSnapshot = {
  linearIssueId: "issue-1",
  identifier: "PAS-1",
  title: "Add widgets",
  description: "Widgets for everyone",
  acceptanceCriteria: null,
  subIssues: [],
};

/**
 * The Linear shim on the fake tracker and a fake poll source that returns what changed after the
 * time it is asked for. A missing issue reads as Linear's entity-not-found error.
 */
function linearFixture() {
  const tracker = createFakeTracker([ISSUE]);
  const sessions: PolledSession[] = [];
  const issues: PolledIssue[] = [];
  const pollSource: IntakePollSource = {
    async poll(sinceMs): Promise<IntakeSighting> {
      return {
        sessions: sessions.filter((session) => session.updatedAtMs > sinceMs),
        issues: issues.filter((issue) => issue.updatedAtMs > sinceMs),
        comments: [],
        activities: [],
        budget: null,
        caughtUp: true,
        queried: true,
      };
    },
  };
  const provider = createLinearIssueProvider({
    tracker: {
      async loadEpic(id) {
        if (!tracker.epics.has(id)) throw new LinearEntityNotFoundError("Entity not found: Issue");
        return tracker.loadEpic(id);
      },
      listDeps: (id) => tracker.listDeps(id),
      setStatus: (update, options) => tracker.setStatus(update, options),
      createIssueAttachment: (input, options) => tracker.createIssueAttachment!(input, options),
    },
    webhookSecret: async () => SECRET,
    pollSource,
    users: async (id) => (id === "linear-user-1" ? { id, name: "Sam", email: null } : null),
    connection: async () => ({ connected: true }),
    now: () => NOW,
  });
  return { provider, tracker, sessions, issues };
}

function sessionCreated(): Record<string, unknown> {
  return {
    type: "AgentSessionEvent",
    action: "created",
    organizationId: "org-1",
    createdAt: new Date(NOW - 1_000).toISOString(),
    agentSession: {
      id: "session-1",
      issue: { id: "issue-1", identifier: "PAS-1" },
      creatorId: "linear-user-1",
      createdAt: new Date(NOW - 1_000).toISOString(),
    },
    webhookTimestamp: NOW,
  };
}

function issueUpdate(input: {
  data: Record<string, unknown>;
  updatedFrom: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    type: "Issue",
    action: "update",
    organizationId: "org-1",
    createdAt: new Date(NOW - 1_000).toISOString(),
    actor: { id: "linear-user-2" },
    data: input.data,
    updatedFrom: input.updatedFrom,
    webhookTimestamp: NOW,
  };
}

function signed(payload: Record<string, unknown>, deliveryId: string): IssueWebhookRequest {
  const body = JSON.stringify(payload);
  return {
    headers: {
      "content-type": "application/json",
      "linear-delivery": deliveryId,
      "linear-signature": createHmac("sha256", SECRET).update(body).digest("hex"),
    },
    body: new TextEncoder().encode(body),
    receivedAtMs: NOW,
  };
}
