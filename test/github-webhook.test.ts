import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pawsPaths, saveGitHubWebhookSecrets } from "../src/config";
import { sealSecret, useDatabaseSecrets } from "../src/credentials";
import { readSecretSteps, secretVersionsSteps, writeSecretSteps } from "../src/db";
import { checkGitHubSignature, handleGitHubWebhook } from "../src/github";
import { startPaws } from "../src/index";
import { setJournalSink } from "../src/journal";
import { startServer } from "../src/server";
import { migratedHome, tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { githubDeliveryRows } from "./pglite-fixtures";

const secret = "synthetic-github-webhook-secret";
function request(
  payload: string,
  change: Record<string, string> = {},
  signingSecret = secret,
): Request {
  return new Request("http://localhost/webhooks/github", {
    method: "POST",
    body: payload,
    headers: {
      "x-hub-signature-256": `sha256=${createHmac("sha256", signingSecret).update(payload).digest("hex")}`,
      "x-github-delivery": "delivery-1",
      "x-github-event": "ping",
      ...change,
    },
  });
}

test("the GitHub route reads a pending secret saved by another instance only after a mismatch", async () => {
  const { db, close } = await tempStore();
  const home = tempHome();
  const { secretsDir } = pawsPaths(home);
  const name = "github-browser-app.json";
  const pendingWebhookSecret = "pending-github-webhook-secret";
  let refreshes = 0;
  await saveGitHubWebhookSecrets(home, { webhookSecret: secret });
  const table = await useDatabaseSecrets(
    {
      ...db,
      run: (steps) => {
        if (steps === secretVersionsSteps) refreshes += 1;
        return db.run(steps);
      },
    },
    secretsDir,
    { refreshMs: 60_000 },
  );
  const accepted: string[] = [];
  const server = startServer({
    port: 0,
    webhooks: false,
    statusEnv: { PAWS_HOME: home },
    githubWebhook: { accept: async ({ deliveryId }) => accepted.push(deliveryId) },
  });
  const send = (delivery: Request) =>
    fetch(new Request(`http://127.0.0.1:${server.port}/webhooks/github`, delivery));
  try {
    const initialReads = refreshes;
    expect((await send(request("{}", { "x-hub-signature-256": "" }))).status).toBe(401);
    expect((await send(request("{}", { "x-hub-signature-256": "bad" }))).status).toBe(401);
    expect((await send(request("{}"))).status).toBe(200);
    expect(refreshes).toBe(initialReads);

    const row = sealSecret(
      secretsDir,
      name,
      JSON.stringify({ webhookSecret: secret, pendingWebhookSecret }),
    );
    const previous = await db.run((q) => readSecretSteps(q, name));
    await db.run((q) => writeSecretSteps(q, name, row, previous!.version));
    expect(
      (await send(request("{}", { "x-github-delivery": "pending" }, pendingWebhookSecret))).status,
    ).toBe(200);
    expect((await send(request("{}", { "x-github-delivery": "current" }))).status).toBe(200);
    expect(refreshes).toBe(initialReads + 1);
    expect(accepted).toEqual(["delivery-1", "pending", "current"]);
  } finally {
    await server.stop(true);
    await table.close();
    await close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("a failed GitHub secret refresh is journaled and rejects the delivery", async () => {
  const journal: string[] = [];
  const restore = setJournalSink((line) => journal.push(line));
  let refreshes = 0;
  try {
    const response = await handleGitHubWebhook(
      request("{}"),
      "stale-secret",
      undefined,
      async () => {
        refreshes += 1;
        throw new Error("fixture secret refresh failed");
      },
    );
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
  const body = JSON.stringify({ zen: "京都" });
  const valid = request(body);
  expect(
    (await handleGitHubWebhook(new Request(valid, { body: body + " " }), secret, inbox)).status,
  ).toBe(401);
  expect(
    (await handleGitHubWebhook(request(body, { "x-hub-signature-256": "" }), secret, inbox)).status,
  ).toBe(401);
  expect((await handleGitHubWebhook(request(body), null, inbox)).status).toBe(401);
  expect((await handleGitHubWebhook(request("invalid"), secret, inbox)).status).toBe(400);
  expect(
    (await handleGitHubWebhook(request(body, { "x-github-delivery": "" }), secret, inbox)).status,
  ).toBe(400);
  expect(accepted).toEqual([]);
  expect((await handleGitHubWebhook(request(body), secret, inbox)).status).toBe(200);
  expect(accepted).toEqual([{ deliveryId: "delivery-1", event: "ping", payload: body }]);
});

test("GitHub webhook does not acknowledge a verified event until its inbox accepts it", async () => {
  const body = JSON.stringify({ action: "opened" });
  expect((await handleGitHubWebhook(request(body), secret)).status).toBe(503);
  const response = await handleGitHubWebhook(request(body), secret, {
    async accept() {
      throw new Error(secret);
    },
  });
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain(secret);
});

test("the running GitHub endpoint persists verified deliveries and deduplicates them across restart", async () => {
  const home = await migratedHome();
  const env = { PAWS_HOME: home, PAWS_PORT: "0", GITHUB_WEBHOOK_SECRET: secret };
  let paws = await startPaws(env);
  const payload = JSON.stringify({ action: "opened", pull_request: { number: 1 } });
  try {
    const send = () => {
      const delivery = request(payload);
      return fetch(`http://127.0.0.1:${paws.server.port}/webhooks/github`, {
        method: "POST",
        body: payload,
        headers: delivery.headers,
      });
    };
    expect((await send()).status).toBe(200);
    expect(await githubDeliveryRows(paws.store)).toHaveLength(1);
    await paws.stop();
    paws = await startPaws(env);
    expect((await send()).status).toBe(200);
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
    await paws.stop();
    rmSync(home, { recursive: true, force: true });
  }
});
