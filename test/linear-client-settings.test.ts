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
const MARKERS = /(old|new)-(id|secret|hook)-marker/;
const OLD = ["old-id-marker", "old-secret-marker", "old-hook-marker"];
const NEW = ["old-id-marker", "old-secret-marker", "new-hook-marker"];
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

async function instance(env: Record<string, string> = {}, auditFails = false) {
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
  const audits: string[] = [];
  const headers = { "content-type": "application/json", "x-paws-csrf": "csrf" };
  const call = async (values: Record<string, string>, role = "admin") => {
    const request = new Request(url, { method: "POST", headers, body: JSON.stringify(values) });
    const response = (await handleLinearClientSettingsRequest(request, {
      home,
      csrfToken: "csrf",
      env,
      role,
      audit: async (action, subject) => {
        if (auditFails) throw new Error("audit write failed");
        audits.push(`${action}: ${subject}`);
      },
    }))!;
    const text = await response.text();
    expect(text).not.toMatch(MARKERS);
    return `${response.status} ${text}`;
  };
  const stored = async () => {
    const now = await resolveLinearClient(handle.db, dir);
    return [now.clientId, now.clientSecret, now.webhookSecret];
  };
  return { db: handle.db, home, audits, call, stored };
}

const hook = { webhookSecret: "new-hook-marker" };

test("an admin rotation replaces the webhook secret the running server checks", async () => {
  const { home, audits, call, stored } = await instance();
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
  expect(await call(hook)).toBe('200 {"rotated":true}');
  expect([await deliver("new-hook-marker"), await deliver("old-hook-marker")]).toEqual([500, 401]);
  expect(await stored()).toEqual(NEW);
  expect(audits).toEqual(["settings.linear_client: Rotated the Linear webhook secret"]);
  await removeSecret(join(home, "secrets", "linear-webhook"));
  expect([await deliver("new-hook-marker"), await deliver("old-hook-marker")]).toEqual([401, 401]);
});

test("a failed webhook secret write leaves the old value in place", async () => {
  const { db, call, stored } = await instance();
  await seed(db, (q) =>
    q.orm.execute(
      sql`ALTER TABLE secret ADD CONSTRAINT fail_webhook CHECK (name <> 'linear-webhook' OR version = 1)`,
    ),
  );
  expect(await call(hook)).toMatch(/^503 .*The previous webhook secret stays in use/);
  expect(await stored()).toEqual(OLD);
});

test("a member, an environment-set secret or new client values change nothing", async () => {
  const member = await instance();
  expect(await member.call(hook, "member")).toStartWith("403 ");
  const environment = await instance({ LINEAR_WEBHOOK_SECRET: "env-hook-marker" });
  expect(await environment.call(hook)).toMatch(
    /^409 .*Set by environment variable LINEAR_WEBHOOK_SECRET/,
  );
  const client = await instance();
  expect(await client.call({ ...hook, clientId: "new-id-marker" })).toMatch(
    /^400 .*Client rotation follows in PAS-2898/,
  );
  expect(await client.call({ ...hook, clientSecret: "new-secret-marker" })).toMatch(/^400 /);
  for (const run of [member, environment, client]) {
    expect([run.audits, await run.stored()]).toEqual([[], OLD]);
  }
});

test("an audit failure after the save still reports the committed rotation", async () => {
  const { call, stored } = await instance({}, true);
  expect(await call(hook)).toBe('200 {"rotated":true}');
  expect(await stored()).toEqual(NEW);
});
