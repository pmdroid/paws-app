import { TIMESTAMP_WINDOW_MS, createLinearWebhookRoute, parseAgentEvent } from "../src/linear";
import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { startPaws } from "../src/index";
import { migratedHome } from "./helpers";
import { localEnv, ownPage } from "./local-paws";

const SECRET = "webhook-secret";

describe("linear webhooks", () => {
  test.each([
    ["a missing signature", ""],
    ["an unset secret", undefined],
    ["a malformed signature", "x"],
    ["a wrong signature", "ff".repeat(32)],
    ["an old delivery", undefined],
    ["a delivery without a time", undefined],
  ] as const)("refuses %s without calling the plugin", async (reason, signature) => {
    const now = 1_700_000_000_000;
    const calls: string[] = [];
    const at = reason === "an old delivery" ? now - TIMESTAMP_WINDOW_MS - 1 : now;
    const body =
      reason === "a delivery without a time"
        ? JSON.stringify({ type: "AgentSessionEvent", action: "created" })
        : agentBody(at, "ses_1", "iss_1");
    const request = new Request(
      "http://127.0.0.1/webhooks/linear",
      signedInit(body, SECRET, "del-1", signature),
    );
    request.headers.set("linear-timestamp", String(now));
    const response = await createLinearWebhookRoute({
      webhookSecrets: async () => [reason === "an unset secret" ? null : SECRET],
      workspaceFor: async () => "workspace",
      membersChanged: async () => calls.push("members"),
      plugin: async () => {
        calls.push("plugin");
        return new Response(null, { status: 200 });
      },
      setCursor: async (name) => void calls.push(name),
      now: () => now,
    })(request);
    expect(response.status).toBe(401);
    expect(calls).toEqual([]);
  });

  test("a verified delivery waits for its workspace to be connected", async () => {
    const now = Date.now();
    const request = new Request(
      "https://paws.example/webhooks/linear",
      signedInit(agentBody(now, "session", "issue"), SECRET, "del-wait"),
    );
    const route = createLinearWebhookRoute({
      webhookSecrets: async () => [SECRET],
      workspaceFor: async () => null,
      plugin: async () => {
        throw new Error("No workspace is connected");
      },
      setCursor: async () => {
        throw new Error("No delivery was accepted");
      },
      now: () => now,
    });
    expect((await route(request)).status).toBe(503);
  });

  test("a prompted /paws stop reply arrives as a stop signal", () => {
    const signal = (body: string) =>
      parseAgentEvent(
        JSON.stringify({
          type: "AgentSessionEvent",
          action: "prompted",
          agentSession: { id: "ses_1", issueId: "iss_1" },
          agentActivity: { id: "act", content: { type: "prompt", body } },
        }),
        "delivery",
        1,
      )?.signal;
    expect(signal("  /paws stop please")).toBe("stop");
    expect(signal("Please do not /paws stop yet")).toBeNull();
  });

  test("startPaws leaves webhook routes off unless PAWS_WEBHOOKS is set", async () => {
    const home = await migratedHome();
    const paws = await startPaws({
      ...localEnv(home),
      LINEAR_WEBHOOK_SECRET: SECRET,
    });
    try {
      const now = Date.now();
      const body = agentBody(now, "ses_http", "iss_http");
      const base = `http://${paws.server.hostname}:${paws.server.port}`;
      const hidden = await send(base, signedInit(body, SECRET, "del-http"));
      expect(hidden.status).toBe(404);
      const github = await fetch(`${base}/webhooks/github`, {
        method: "POST",
        headers: ownPage(base),
      });
      expect(github.status).toBe(404);
      expect(await paws.store.run((q) => q.all(q.orm.select().from(q.t.inboxEvent)))).toEqual([]);
    } finally {
      await paws.stop();
    }
  });

  test("an environment secret cannot authorize a delivery before configuration", async () => {
    const home = await migratedHome();
    const paws = await startPaws({
      ...localEnv(home),
      LINEAR_WEBHOOK_SECRET: SECRET,
      PAWS_WEBHOOKS: "true",
    });
    try {
      const now = Date.now();
      const body = agentBody(now, "ses_http", "iss_http");
      const base = `http://${paws.server.hostname}:${paws.server.port}`;
      const waiting = await send(base, signedInit(body, SECRET, "del-http"));
      expect(waiting.status).toBe(401);
      const bad = await send(base, signedInit(body, "other-secret", "del-bad"));
      expect(bad.status).toBe(401);
      expect(await paws.store.run((q) => q.all(q.orm.select().from(q.t.inboxEvent)))).toEqual([]);
    } finally {
      await paws.stop();
    }
  });
});

const send = (base: string, init: RequestInit) =>
  fetch(`${base}/webhooks/linear`, {
    ...init,
    headers: { ...(init.headers as Record<string, string>), ...ownPage(base) },
  });

function agentBody(now: number, sessionId: string, issueId: string): string {
  return JSON.stringify({
    type: "AgentSessionEvent",
    action: "created",
    webhookTimestamp: now,
    agentSession: { id: sessionId, issueId },
  });
}

function signedInit(
  body: string,
  secret: string,
  deliveryId: string,
  signature = createHmac("sha256", secret).update(body).digest("hex"),
): RequestInit {
  return {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "linear-signature": signature,
      "linear-delivery": deliveryId,
    },
    body,
  };
}
