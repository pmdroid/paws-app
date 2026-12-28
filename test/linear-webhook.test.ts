import { createSourceWebhookRoute } from "../src/source-wiring";
import { receiver } from "./source-context";
import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { createLinearSource } from "../packages/plugin-linear/src/linear";
import { startPaws } from "../src/index";
import { migratedHome } from "./helpers";
import { localEnv, ownPage } from "./local-paws";

const SECRET = "webhook-secret";

describe("linear webhooks", () => {
  test("a verified delivery waits for its workspace to be connected", async () => {
    const now = Date.now();
    const request = new Request(
      "https://paws.example/webhooks/linear",
      signedInit(agentBody(now, "session", "issue"), SECRET, "del-wait"),
    );
    const route = createSourceWebhookRoute({
      source: "linear",
      receive: receiver(SECRET, now),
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

  test("an environment secret cannot authorize a delivery before configuration", async () => {
    const home = await migratedHome();
    const paws = await startPaws(
      {
        ...localEnv(home),
        LINEAR_WEBHOOK_SECRET: SECRET,
        PAWS_WEBHOOKS: "true",
      },
      { issueSources: [createLinearSource({})] },
    );
    try {
      const now = Date.now();
      const body = agentBody(now, "ses_http", "iss_http");
      const base = `http://${paws.server.hostname}:${paws.server.port}`;
      const waiting = await send(base, signedInit(body, SECRET, "del-http"));
      expect(waiting.status).toBe(503);
      const bad = await send(base, signedInit(body, "other-secret", "del-bad"));
      expect(bad.status).toBe(503);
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
