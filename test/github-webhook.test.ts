import { expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { checkGitHubSignature } from "../packages/plugin-github/src/github";
import { startPaws } from "../src/index";
import { setJournalSink } from "../src/journal";
import { migratedHome, withHomeStore } from "./helpers";
import { saveGitHubAppFields } from "../src/config";
import { useDatabaseSecrets } from "../src/credentials";
import { ownPage } from "./local-paws";
import { githubDeliveryRows } from "./pglite-fixtures";
import { gitHub } from "./plugin-sources";
import { postGitHubWebhook } from "./github-host";

const secret = "synthetic-github-webhook-secret";
function request(payload: string, change: Record<string, string> = {}): Request {
  return new Request("http://localhost/webhooks/github", {
    method: "POST",
    body: payload,
    headers: {
      "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(payload).digest("hex")}`,
      "x-github-delivery": "delivery-1",
      "x-github-event": "ping",
      ...change,
    },
  });
}

test("a failed GitHub secret refresh is journaled and rejects the delivery", async () => {
  const journal: string[] = [];
  const restore = setJournalSink((line) => journal.push(line));
  let refreshes = 0;
  try {
    const response = await postGitHubWebhook(request("{}"), "stale-secret", undefined, async () => {
      refreshes += 1;
      throw new Error("fixture secret refresh failed");
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ ok: false, reason: "invalid_signature" });
    expect(refreshes).toBe(1);
    expect(journal).toEqual([expect.stringContaining("fixture secret refresh failed")]);
  } finally {
    restore();
  }
});

test("GitHub signature verification matches its published HMAC test vector", () => {
  expect(
    checkGitHubSignature({
      secret: "It's a Secret to Everybody",
      body: Buffer.from("Hello, World!"),
      signature: "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17",
    }),
  ).toEqual({ ok: true });
  expect(
    checkGitHubSignature({ secret, signature: "sha256=bad", body: Buffer.from("{}") }),
  ).toEqual({ ok: false, reason: "invalid_signature" });
});

test("GitHub webhook rejects unsigned, changed or invalid payloads before accepting a delivery", async () => {
  const accepted: unknown[] = [];
  const inbox = {
    accept: async (value: unknown) => {
      accepted.push(value);
    },
  };
  const parsed = { zen: "京都" };
  const body = JSON.stringify(parsed);
  const valid = request(body);
  expect(
    (await postGitHubWebhook(new Request(valid, { body: body + " " }), secret, inbox)).status,
  ).toBe(401);
  expect(
    (await postGitHubWebhook(request(body, { "x-hub-signature-256": "" }), secret, inbox)).status,
  ).toBe(401);
  expect((await postGitHubWebhook(request(body), null, inbox)).status).toBe(401);
  const invalid = await postGitHubWebhook(request("invalid"), secret, inbox);
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toEqual({ ok: false, reason: "invalid_payload" });
  expect(
    (await postGitHubWebhook(request(body, { "x-github-delivery": "" }), secret, inbox)).status,
  ).toBe(400);
  expect(accepted).toEqual([]);
  expect((await postGitHubWebhook(request(body), secret, inbox)).status).toBe(200);
  expect(accepted).toEqual([
    {
      deliveryId: "delivery-1",
      connection: null,
      event: "ping",
      repository: null,
      pullNumber: null,
      detail: { kind: "notice" },
    },
  ]);
});

test("GitHub webhook does not acknowledge a verified event until its inbox accepts it", async () => {
  const body = JSON.stringify({ action: "opened" });
  expect((await postGitHubWebhook(request(body), secret)).status).toBe(503);
  const response = await postGitHubWebhook(request(body), secret, {
    async accept() {
      throw new Error(secret);
    },
  });
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain(secret);
});

test("the running GitHub endpoint persists verified deliveries and deduplicates them across restart", async () => {
  const home = await migratedHome();
  await withHomeStore(home, async (db) => {
    const secrets = await useDatabaseSecrets(db, join(home, "secrets"));
    await saveGitHubAppFields(home, { webhookSecret: secret });
    await secrets.close();
  });
  const env = {
    PAWS_HOME: home,
    PAWS_PUBLIC_DASHBOARD: "1",
    PAWS_PORT: "0",
    PAWS_HOST: "127.0.0.1",
    PAWS_PUBLIC_URL: "https://paws.example",
    PAWS_PUBLIC_TLS: "proxy",
    PAWS_SIGN_IN: "github",
  };
  let paws = await startPaws(env, { gitHub });
  const payload = JSON.stringify({ action: "opened", pull_request: { number: 1 } });
  const parse = spyOn(JSON, "parse");
  const payloadParses = () => parse.mock.calls.filter(([value]) => value === payload).length;
  try {
    const send = () => {
      const origin = `http://127.0.0.1:${paws.server.port}`;
      const delivery = request(payload, ownPage(origin));
      return fetch(`${origin}/webhooks/github`, {
        method: "POST",
        body: payload,
        headers: delivery.headers,
      });
    };
    expect((await send()).status).toBe(200);
    expect(payloadParses()).toBe(1);
    expect(await githubDeliveryRows(paws.store)).toHaveLength(1);
    await paws.stop();
    paws = await startPaws(env, { gitHub });
    expect((await send()).status).toBe(200);
    expect(payloadParses()).toBe(2);
    expect(await githubDeliveryRows(paws.store)).toMatchObject([
      { deliveryId: "delivery-1", event: "ping", receivedAt: expect.any(Number) },
    ]);
    await paws.stop();
    const stored = readdirSync(paws.paths.pgliteDir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => readFileSync(join(entry.parentPath, entry.name)).toString("latin1"));
    expect(stored.length).toBeGreaterThan(0);
    expect(stored.some((text) => text.includes(secret))).toBe(false);
  } finally {
    parse.mockRestore();
    await paws.stop();
    rmSync(home, { recursive: true, force: true });
  }
});

test("a verified ping confirms the receiver, unknown events are ignored and only Issues sees the body", async () => {
  const calls: string[] = [];
  const inbox: NonNullable<Parameters<typeof postGitHubWebhook>[2]> = {
    async accept(delivery) {
      expect(delivery).not.toHaveProperty("body");
      expect(delivery).not.toHaveProperty("payload");
      calls.push(delivery.event);
    },
    async confirmed(_, id) {
      calls.push("confirmed " + id);
    },
    async issues(value, original) {
      expect(value).toEqual({ issue: { number: 7 } });
      expect(await original.json()).toEqual(value);
      calls.push("issue source");
      return null;
    },
  };
  const send = (event: string, id = event) =>
    postGitHubWebhook(
      request('{"issue":{"number":7}}', { "x-github-event": event, "x-github-delivery": id }),
      ["previous", secret],
      inbox,
    );
  expect((await send("unsupported", "")).status).toBe(400);
  expect((await send("unsupported")).status).toBe(200);
  expect(calls).toEqual([]);
  expect((await send("ping")).status).toBe(200);
  expect(calls).toEqual(["ping", "confirmed ping"]);
  expect((await send("issues")).status).toBe(200);
  expect(calls).toEqual(["ping", "confirmed ping", "issue source", "issues", "confirmed issues"]);
});
