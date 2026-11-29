import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { readSecretFile, saveSecret, useDatabaseSecrets } from "../src/credentials";
import { readSecretSteps, writeSecretSteps } from "../src/db";
import { startServer } from "../src/server";
import { handleLinearWebhookSecretSettingsRequest, linearWebhookSecret } from "../src/settings";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";

const url = "http://127.0.0.1:8787/api/settings/linear-client/webhook-secret";
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

async function instance(env: Record<string, string> = {}) {
  const handle = await tempStore();
  const home = tempHome();
  const dir = join(home, "secrets");
  const secrets = await useDatabaseSecrets(handle.db, dir);
  cleanup.push(() => handle.close());
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  cleanup.push(() => secrets.close());
  await saveSecret(join(dir, "linear-webhook"), "old-hook-marker");
  const audits: string[] = [];
  const audit = async (action: string, subject: string) =>
    void audits.push(`${action}: ${subject}`);
  const call = async (role = "admin", csrf = "csrf") => {
    const headers = { "content-type": "application/json", "x-paws-csrf": csrf };
    const body = JSON.stringify({ webhookSecret: " new-hook-marker " });
    const response = (await handleLinearWebhookSecretSettingsRequest(
      new Request(url, { method: "POST", headers, body }),
      { home, csrfToken: "csrf", env, role, audit },
    ))!;
    const text = await response.text();
    expect(text).not.toMatch(/(old|new)-hook-marker/);
    return `${response.status} ${text}`;
  };
  const stored = () => readSecretFile(join(dir, "linear-webhook"), false);
  const server = startServer({
    hostname: "127.0.0.1",
    port: 0,
    webhooks: true,
    linearWebhookSecret: () => linearWebhookSecret(handle.db, home, {}),
  });
  cleanup.push(() => server.stop(true));
  const deliver = async (secret: string) => {
    const body = JSON.stringify({ webhookTimestamp: Date.now() });
    const signature = createHmac("sha256", secret).update(body).digest("hex");
    const headers = { "linear-signature": signature, "linear-delivery": "delivery-1" };
    const at = `http://127.0.0.1:${server.port}/webhooks/linear`;
    return (await fetch(at, { method: "POST", headers, body })).status;
  };
  const health = async () => (await fetch(`http://127.0.0.1:${server.port}/health`)).text();
  return { db: handle.db, dir, audits, call, stored, deliver, health };
}

test("a rotated webhook secret is used for the next delivery without a restart", async () => {
  const { audits, call, stored, deliver } = await instance();
  expect([await deliver("old-hook-marker"), await deliver("new-hook-marker")]).toEqual([500, 401]);
  expect([await call(), stored()]).toEqual(['200 {"rotated":true}', "new-hook-marker"]);
  expect(audits).toEqual(["settings.linear_webhook_secret: Rotated the Linear webhook secret"]);
  expect([await deliver("new-hook-marker"), await deliver("old-hook-marker")]).toEqual([500, 401]);
});

test("a secret another process stored is read on the next delivery, failing closed", async () => {
  const { db, dir, call, deliver, health } = await instance();
  await call();
  const sealed = (await db.run((q) => readSecretSteps(q, "linear-webhook")))!.value!;
  await saveSecret(join(dir, "linear-webhook"), "old-hook-marker");
  await db.run((q) => writeSecretSteps(q, "linear-webhook", sealed, 3));
  expect([await deliver("new-hook-marker"), await deliver("old-hook-marker")]).toEqual([500, 401]);
  await db.run((q) => writeSecretSteps(q, "linear-webhook", "unreadable", 4));
  expect(await deliver("new-hook-marker")).toBe(401);
  expect(await health()).toMatch(/"linearWebhook":\{"status":"skipped","reason":"not_configured"/);
});

test("a member, a missing CSRF token or an environment-set secret changes nothing", async () => {
  const member = await instance();
  const refused = [await member.call("member"), await member.call("admin", "wrong")];
  expect(refused.map((text) => text.slice(0, 3))).toEqual(["403", "403"]);
  expect([member.audits, member.stored()]).toEqual([[], "old-hook-marker"]);
  const environment = await instance({ LINEAR_WEBHOOK_SECRET: "env-hook-marker" });
  expect(await environment.call()).toMatch(/^409 .*Set by environment variable LINEAR_WEBHOOK/);
  expect([environment.audits, environment.stored()]).toEqual([[], "old-hook-marker"]);
});
