import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { sealSecret } from "../src/credentials";
import { writeSecretSteps } from "../src/db";
import { createLinearWebhookRoute } from "../src/linear";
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
  cleanup.push(() => handle.close());
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const write = (value: string, version: number | null) =>
    handle.db.run((q) => writeSecretSteps(q, "linear-webhook", value, version));
  await write(sealSecret(dir, "linear-webhook", "old-hook-marker"), null);
  const audits: string[] = [];
  const audit = async (action: string, subject: string) =>
    void audits.push(`${action}: ${subject}`);
  const call = async (role = "admin", csrf = "csrf", secret = "new-hook-marker") => {
    const headers = { "content-type": "application/json", "x-paws-csrf": csrf };
    const body = JSON.stringify({ webhookSecret: ` ${secret} ` });
    const response = (await handleLinearWebhookSecretSettingsRequest(
      new Request(url, { method: "POST", headers, body }),
      { store: handle.db, home, csrfToken: "csrf", env, role, audit },
    ))!;
    const text = await response.text();
    expect(text).not.toMatch(/(old|new)-hook-marker/);
    return `${response.status} ${text}`;
  };
  const stored = () => linearWebhookSecret(handle.db, home, {});
  const route = createLinearWebhookRoute({
    webhookSecrets: async () => [await stored()],
    workspaceFor: async () => "ws-1",
    plugin: async () => new Response(null, { status: 200 }),
    setCursor: async () => {},
  });
  const server = startServer({
    port: 0,
    webhooks: true,
    linearWebhookSecret: stored,
    linearPath: { route },
  });
  cleanup.push(() => server.stop(true));
  const deliver = async (secret: string) => {
    const body = JSON.stringify({
      type: "AgentSessionEvent",
      action: "created",
      organizationId: "org-1",
      agentSession: { id: "session-1", issue: { id: "issue-1" } },
      webhookTimestamp: Date.now(),
    });
    const signature = createHmac("sha256", secret).update(body).digest("hex");
    const headers = { "linear-signature": signature, "linear-delivery": "delivery-1" };
    const at = `http://127.0.0.1:${server.port}/webhooks/linear`;
    return (await fetch(at, { method: "POST", headers, body })).status;
  };
  const health = async () => (await fetch(`http://127.0.0.1:${server.port}/health`)).text();
  return { dir, write, audits, call, stored, deliver, health };
}

test("a rotated webhook secret is used for the next delivery without a restart", async () => {
  const { audits, call, stored, deliver } = await instance();
  expect([await deliver("old-hook-marker"), await deliver("new-hook-marker")]).toEqual([200, 401]);
  expect([await call(), await stored()]).toEqual(['200 {"rotated":true}', "new-hook-marker"]);
  expect(audits).toEqual(["settings.linear_webhook_secret: Rotated the Linear webhook secret"]);
  expect([await deliver("new-hook-marker"), await deliver("old-hook-marker")]).toEqual([200, 401]);
});

test("a rotation replaces the stored row whatever another process wrote, failing closed", async () => {
  const { dir, write, call, deliver, health } = await instance();
  await write(sealSecret(dir, "linear-webhook", "new-hook-marker"), 1);
  expect([await deliver("new-hook-marker"), await deliver("old-hook-marker")]).toEqual([200, 401]);
  expect(await call("admin", "csrf", "old-hook-marker")).toBe('200 {"rotated":true}');
  expect([await deliver("old-hook-marker"), await deliver("new-hook-marker")]).toEqual([200, 401]);
  await write("unreadable", 3);
  expect(await deliver("old-hook-marker")).toBe(401);
  expect(await health()).toMatch(/"linearWebhook":\{"status":"skipped","reason":"not_configured"/);
});

test("a member, a missing CSRF token or an environment-set secret changes nothing", async () => {
  const member = await instance();
  const refused = [await member.call("member"), await member.call("admin", "wrong")];
  expect(refused.map((text) => text.slice(0, 3))).toEqual(["403", "403"]);
  expect([member.audits, await member.stored()]).toEqual([[], "old-hook-marker"]);
  const environment = await instance({ LINEAR_WEBHOOK_SECRET: "env-hook-marker" });
  expect(await environment.call()).toMatch(/^409 .*Set by environment variable LINEAR_WEBHOOK/);
  expect([environment.audits, await environment.stored()]).toEqual([[], "old-hook-marker"]);
});
