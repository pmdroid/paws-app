import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
  createInboxStore,
  handleLinearWebhook,
  isQueuedIntake,
  type AcceptedLinearEvent,
  type IntakeQueue,
} from "../src/linear";
import { tempStore } from "./pglite";

const SECRET = "webhook-secret";
const scope = { organizationId: "org", oauthClientId: "client", appUserId: "app" };

function bodies(now: number): Record<string, unknown>[] {
  const session = { ...scope, id: "session", issue: { id: "issue", team: { id: "team" } } };
  const base = { ...scope, createdAt: new Date(now).toISOString(), webhookTimestamp: now };
  return [
    { ...base, type: "AgentSessionEvent", action: "created", agentSession: session },
    {
      ...base,
      type: "AgentSessionEvent",
      action: "prompted",
      agentSession: session,
      agentActivity: { id: "prompt", content: { type: "prompt", body: "Make it blue" } },
    },
    {
      ...base,
      type: "AgentSessionEvent",
      action: "prompted",
      agentSession: session,
      agentActivity: { id: "stop", signal: "stop", content: { type: "prompt", body: "" } },
    },
    {
      ...base,
      type: "PermissionChange",
      action: "teamAccessChanged",
      canAccessAllPublicTeams: false,
      addedTeamIds: [],
      removedTeamIds: ["team"],
    },
    {
      ...base,
      type: "AppUserNotification",
      action: "issueNewComment",
      notification: {
        id: "notification",
        type: "issueNewComment",
        userId: "app",
        issueId: "issue",
        issue: { id: "issue", team: { id: "team" } },
      },
    },
    { ...base, type: "OAuthApp", action: "revoked", appUserId: undefined },
    { ...base, type: "Issue", action: "update", data: { id: "issue" } },
  ];
}

describe("Linear webhook acknowledgement", () => {
  test("a repeated Linear-Delivery is processed once", async () => {
    const { db, close } = await tempStore();
    const store = createInboxStore(db);
    const arrived: string[] = [];
    const followed: string[] = [];
    const release = Promise.withResolvers<void>();
    const intake: IntakeQueue = {
      accepts: isQueuedIntake,
      arrive: (event) => arrived.push(event.dedupeKey),
      wake() {},
      idle: async () => {},
      stop: async () => {},
    };
    const deps = {
      store,
      intake,
      onEvent: async (event: AcceptedLinearEvent) => {
        followed.push(event.dedupeKey);
        await release.promise;
      },
    };
    const [created, , , , notification] = bodies(Date.now());
    const deliveries = [
      { body: created, id: "4b4e7d2c-0d7f-4c36-9b0b-3e1f7f2b9a01" },
      { body: notification, id: "4b4e7d2c-0d7f-4c36-9b0b-3e1f7f2b9a02" },
    ];
    const answers: unknown[] = [];
    for (const retry of [0, 1, 2]) {
      if (retry === 2) {
        release.resolve();
        await Bun.sleep(0);
      }
      for (const { body, id } of deliveries) {
        const raw = JSON.stringify({ ...body, webhookTimestamp: Date.now() + retry });
        const response = await handleLinearWebhook(
          new Request("http://127.0.0.1/webhooks/linear", signedInit(raw, id)),
          SECRET,
          deps,
        );
        expect(response.status).toBe(200);
        answers.push(await response.json());
      }
    }
    expect(answers).toEqual([
      { ok: true, duplicate: false },
      { ok: true, duplicate: false },
      { ok: true, duplicate: true },
      { ok: true, duplicate: true },
      { ok: true, duplicate: true },
      { ok: true, duplicate: true },
    ]);
    expect(arrived).toEqual(["session:session:created"]);
    expect(followed).toHaveLength(1);
    expect((await store.get(followed[0]!))?.deliveryId).toBe(deliveries[1]!.id);
    await close();
  });
});

function signedInit(body: string, deliveryId: string): RequestInit {
  return {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "linear-signature": createHmac("sha256", SECRET).update(body).digest("hex"),
      "linear-delivery": deliveryId,
    },
    body,
  };
}
