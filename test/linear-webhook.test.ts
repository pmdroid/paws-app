import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { startPaws } from "../src/index";
import {
  TIMESTAMP_WINDOW_MS,
  handleLinearWebhook,
  isPawsStop,
  sessionCreatedKey,
  type InboxStore,
} from "../src/linear";
import { createInboxStore } from "../src/linear";
import { migratedHome } from "./helpers";
import { localEnv, ownPage } from "./local-paws";
import { tempStore } from "./pglite";
import { waitFor } from "./wait-for";

const SECRET = "webhook-secret";

describe("linear webhooks", () => {
  test.each([
    ["missing_signature", ""],
    ["missing_secret", undefined],
    ["bad_signature", "x"],
    ["bad_signature", "ff".repeat(32)],
    ["stale_timestamp", undefined],
    ["missing_timestamp", undefined],
  ] as const)("rejects %s without calling the inbox store", async (reason, signature) => {
    const now = 1_700_000_000_000;
    const calls: PropertyKey[] = [];
    const store = new Proxy({} as InboxStore, {
      get: (_, method) => async () => {
        calls.push(method);
        return { inserted: true, handled: false };
      },
    });
    const at = reason === "stale_timestamp" ? now - TIMESTAMP_WINDOW_MS - 1 : now;
    const body =
      reason === "missing_timestamp"
        ? JSON.stringify({ type: "AgentSessionEvent", action: "created" })
        : agentBody(at, "ses_1", "iss_1");
    const request = signedRequest(body, SECRET, "del-1", signature);
    if (reason === "missing_timestamp") request.headers.set("linear-timestamp", String(now));
    const response = await handleLinearWebhook(
      request,
      reason === "missing_secret" ? null : SECRET,
      {
        store,
        now: () => now,
      },
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ ok: false, reason });
    expect(calls).toEqual([]);
  });

  test("commits a delivery before acknowledging and does not wait on the follow-up", async () => {
    const { db, close } = await tempStore();
    const store = createInboxStore(db);
    const now = 1_700_000_000_000;
    const body = agentBody(now, "ses_1", "iss_1");
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: string[] = [];
    let followedUp = false;
    const response = await handleLinearWebhook(signedRequest(body, SECRET, "del-1"), SECRET, {
      store,
      now: () => now,
      onEvent: async (event) => {
        calls.push(event.dedupeKey);
        await gate;
        followedUp = true;
      },
    });
    expect(followedUp).toBe(false);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, duplicate: false });
    expect((await store.listUnhandled()).map((event) => event.dedupeKey)).toEqual([
      sessionCreatedKey("ses_1"),
    ]);
    await waitFor(() => calls.length === 1, { what: "the webhook to start delivering" });
    expect(calls).toEqual([sessionCreatedKey("ses_1")]);

    const replay = await handleLinearWebhook(signedRequest(body, SECRET, "del-2"), SECRET, {
      store,
      now: () => now,
      onEvent: () => {
        calls.push("again");
        return Promise.resolve();
      },
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ ok: true, duplicate: true });
    expect(calls).toEqual([sessionCreatedKey("ses_1")]);

    release();
    await waitFor(async () => (await store.listUnhandled()).length === 0, {
      what: "the delivered event to be marked handled",
    });
    expect(followedUp).toBe(true);
    await close();
  });

  test("a prompted /paws stop reply arrives as a stop signal, like the poller reads it", async () => {
    const { db, close } = await tempStore();
    const store = createInboxStore(db);
    const now = 1_700_000_000_000;
    const prompted = (id: string, body: string) =>
      JSON.stringify({
        webhookTimestamp: now,
        type: "AgentSessionEvent",
        action: "prompted",
        agentSession: { id: "ses_1", issueId: "iss_1" },
        agentActivity: { id, content: { type: "prompt", body } },
      });
    const seen: { body: string | null; signal: string | null }[] = [];
    for (const [id, body] of [
      ["act_1", "  /paws stop please"],
      ["act_2", "Please do not /paws stop yet"],
    ] as const) {
      const response = await handleLinearWebhook(
        signedRequest(prompted(id, body), SECRET, `del-${id}`),
        SECRET,
        {
          store,
          now: () => now,
          onEvent: (event) => {
            seen.push({ body: event.body, signal: event.signal });
            return Promise.resolve();
          },
        },
      );
      expect(response.status).toBe(200);
    }
    await waitFor(() => seen.length === 2, { what: "both prompted events to be delivered" });
    const stop = { body: "  /paws stop please", signal: "stop" };
    const plain = { body: "Please do not /paws stop yet", signal: null };
    expect(seen).toHaveLength(2);
    expect(seen).toEqual(expect.arrayContaining([stop, plain]));
    expect(isPawsStop(stop.body)).toBe(true);
    await close();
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

  test("startPaws answers a signed webhook with 503 until the Linear plugin is connected", async () => {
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
      expect(waiting.status).toBe(503);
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

function signedRequest(
  body: string,
  secret: string,
  deliveryId: string,
  signature?: string,
): Request {
  return new Request(
    "http://127.0.0.1/webhooks/linear",
    signedInit(body, secret, deliveryId, signature),
  );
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
