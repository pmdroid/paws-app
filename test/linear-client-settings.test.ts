import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { removeSecret, saveSecret, useDatabaseSecrets } from "../src/credentials";
import { resolveLinearClient } from "../src/onboarding";
import { startServer } from "../src/server";
import { handleLinearClientSettingsRequest, linearWebhookSecret } from "../src/settings";
import { tempHome } from "./helpers";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const url = "http://127.0.0.1:8787/api/settings/linear-client";
const MARKERS = /old-(id|secret|hook)-marker|new-(id|secret|hook)-marker/;
const NEW = ["new-id-marker", "new-secret-marker", "new-hook-marker"];
const OLD = ["old-id-marker", "old-secret-marker", "old-hook-marker"];
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

async function instance(
  env: Record<string, string> = {},
  linearError = "invalid_grant",
  auditFails = false,
) {
  const handle = await tempStore();
  cleanup.push(() => handle.close());
  const home = tempHome();
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, "secrets");
  const secrets = await useDatabaseSecrets(handle.db, dir);
  cleanup.push(() => secrets.close());
  await saveSecret(
    join(dir, "linear-client.json"),
    JSON.stringify({ clientId: "old-id-marker", clientSecret: "old-secret-marker" }),
  );
  await saveSecret(join(dir, "linear-webhook"), "old-hook-marker");
  const checks: URLSearchParams[] = [];
  const audits: string[] = [];
  const [clientId, clientSecret, webhookSecret] = NEW;
  const body = JSON.stringify({ clientId, clientSecret, webhookSecret });
  const headers = { "content-type": "application/json", "x-paws-csrf": "csrf" };
  const call = async (role = "admin") => {
    const response = (await handleLinearClientSettingsRequest(
      new Request(url, { method: "POST", headers, body }),
      {
        home,
        csrfToken: "csrf",
        env,
        role,
        audit: async (action, subject) => {
          if (auditFails) throw new Error("audit write failed");
          audits.push(`${action}: ${subject}`);
        },
        fetch: (async (_input: unknown, init?: RequestInit) => {
          checks.push(new URLSearchParams(String(init?.body)));
          return Response.json({ error: linearError }, { status: 400 });
        }) as unknown as typeof fetch,
      },
    ))!;
    const text = await response.text();
    expect(text).not.toMatch(MARKERS);
    return `${response.status} ${text}`;
  };
  const stored = async () => {
    const now = await resolveLinearClient(handle.db, dir);
    return [now.clientId, now.clientSecret, now.webhookSecret];
  };
  return { db: handle.db, home, checks, audits, call, stored };
}

test("an admin rotation checks the client with Linear and replaces all three values", async () => {
  const { home, checks, audits, call, stored } = await instance();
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
  expect(await deliver("new-hook-marker")).toBe(401);
  expect(await call()).toBe('200 {"rotated":true,"restartRequired":true}');
  expect([await deliver("new-hook-marker"), await deliver("old-hook-marker")]).toEqual([500, 401]);
  expect(checks.map((form) => [form.get("client_id"), form.get("client_secret")])).toEqual([
    NEW.slice(0, 2),
  ]);
  expect(await stored()).toEqual(NEW);
  expect(audits).toEqual(["settings.linear_client: Rotated the Linear client and webhook secret"]);
  await removeSecret(join(home, "secrets", "linear-webhook"));
  expect([await deliver("new-hook-marker"), await deliver("old-hook-marker")]).toEqual([401, 401]);
});

test("a failed webhook secret write leaves all three old values in place", async () => {
  const { db, call, stored } = await instance();
  await seed(db, (q) =>
    q.orm.execute(
      sql`ALTER TABLE secret ADD CONSTRAINT fail_webhook CHECK (name <> 'linear-webhook' OR version = 1)`,
    ),
  );
  expect(await call()).toMatch(/^503 .*The previous Linear client stays in use/);
  expect(await stored()).toEqual(OLD);
});

test("a member, an environment-set value, or a client Linear refuses changes nothing", async () => {
  const member = await instance();
  expect(await member.call("member")).toStartWith("403 ");
  expect(await member.stored()).toEqual(OLD);
  const environment = await instance({ LINEAR_WEBHOOK_SECRET: "env-hook-marker" });
  expect(await environment.call()).toMatch(
    /^409 .*Set by environment variable LINEAR_WEBHOOK_SECRET/,
  );
  expect([environment.checks, await environment.stored()]).toEqual([[], OLD]);
  const rejected = await instance({}, "invalid_client");
  expect(await rejected.call()).toMatch(/^422 .*Linear did not accept the new client/);
  expect([rejected.audits, await rejected.stored()]).toEqual([[], OLD]);
});

test("an audit failure after the save still reports the committed rotation", async () => {
  const { call, stored } = await instance({}, "invalid_grant", true);
  expect(await call()).toBe('200 {"rotated":true,"restartRequired":true}');
  expect(await stored()).toEqual(NEW);
});
