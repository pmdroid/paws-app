import { afterEach, expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { readSecretFile, saveSecret, useDatabaseSecrets } from "../src/credentials";
import { startServer } from "../src/server";
import { handleLinearWebhookSecretSettingsRequest, linearWebhookSecret } from "../src/settings";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";

const url = "http://127.0.0.1:8787/api/settings/linear-client/webhook-secret";
const MARKERS = /(old|new)-hook-marker/;
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

async function instance(env: Record<string, string> = {}, auditFails = false) {
  const handle = await tempStore();
  const home = tempHome();
  const dir = join(home, "secrets");
  const secrets = await useDatabaseSecrets(handle.db, dir);
  cleanup.push(() => handle.close());
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  cleanup.push(() => secrets.close());
  await saveSecret(join(dir, "linear-webhook"), "old-hook-marker");
  const audits: string[] = [];
  const audit = async (action: string, subject: string) => {
    if (auditFails) throw new Error("audit write failed");
    audits.push(`${action}: ${subject}`);
  };
  const call = async (role = "admin", csrf = "csrf") => {
    const headers = { "content-type": "application/json", "x-paws-csrf": csrf };
    const body = JSON.stringify({ webhookSecret: " new-hook-marker " });
    const response = (await handleLinearWebhookSecretSettingsRequest(
      new Request(url, { method: "POST", headers, body }),
      { home, csrfToken: "csrf", env, role, audit },
    ))!;
    const text = await response.text();
    expect(text).not.toMatch(MARKERS);
    return `${response.status} ${text}`;
  };
  const stored = () => readSecretFile(join(dir, "linear-webhook"), false);
  const server = startServer({
    hostname: "127.0.0.1",
    port: 0,
    webhooks: true,
    linearWebhookSecret: () => linearWebhookSecret(home, {}),
  });
  cleanup.push(() => server.stop(true));
  const deliver = async (secret: string) => {
    const body = JSON.stringify({ webhookTimestamp: Date.now() });
    const signature = createHmac("sha256", secret).update(body).digest("hex");
    const headers = { "linear-signature": signature, "linear-delivery": "delivery-1" };
    const at = `http://127.0.0.1:${server.port}/webhooks/linear`;
    return (await fetch(at, { method: "POST", headers, body })).status;
  };
  return { home, audits, call, stored, deliver };
}

test("a rotated webhook secret is used for the next delivery without a restart", async () => {
  const { audits, call, stored, deliver } = await instance();
  expect([await deliver("old-hook-marker"), await deliver("new-hook-marker")]).toEqual([500, 401]);
  expect([await call(), stored()]).toEqual(['200 {"rotated":true}', "new-hook-marker"]);
  expect([await deliver("new-hook-marker"), await deliver("old-hook-marker")]).toEqual([500, 401]);
  expect(audits).toEqual(["settings.linear_webhook_secret: Rotated the Linear webhook secret"]);
});

test("a stored webhook secret that can't be decrypted refuses every delivery", async () => {
  const { home, deliver } = await instance();
  const key = process.env.PAWS_SECRET_KEY;
  cleanup.push(() =>
    key === undefined ? delete process.env.PAWS_SECRET_KEY : (process.env.PAWS_SECRET_KEY = key),
  );
  process.env.PAWS_SECRET_KEY = randomBytes(32).toString("base64");
  expect(linearWebhookSecret(home, {})).toBeNull();
  expect(await deliver("old-hook-marker")).toBe(401);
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

test("an audit failure after the save still reports the committed rotation", async () => {
  const { call, stored } = await instance({}, true);
  expect([await call(), stored()]).toEqual(['200 {"rotated":true}', "new-hook-marker"]);
});
