import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { sealSecret } from "../src/credentials";
import { writeSecretSteps } from "../src/db";
import { createLinearAuth, writeStoredToken } from "../src/linear";
import { createBrowserOnboarding, resolveLinearClient } from "../src/onboarding";
import { handleLinearClientSettingsRequest } from "../src/settings";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";

const url = "http://127.0.0.1:8787/api/settings/linear-client";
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
  const db = handle.db;
  const pair = JSON.stringify({ clientId: "old-client", clientSecret: "old-secret-marker" });
  const row = sealSecret(dir, "linear-browser-client.json", pair);
  await db.run((q) => writeSecretSteps(q, "linear-browser-client.json", row, null));
  const audits: string[] = [];
  const audit = async (action: string, subject: string) =>
    void audits.push(`${action}: ${subject}`);
  const call = async (body: Record<string, string>, role = "admin", csrf = "csrf") => {
    const headers = { "content-type": "application/json", "x-paws-csrf": csrf };
    const request = new Request(url, { method: "POST", headers, body: JSON.stringify(body) });
    const response = (await handleLinearClientSettingsRequest(request, {
      ...{ store: db, home, csrfToken: "csrf", env, role, audit },
    }))!;
    const text = await response.text();
    expect(text).not.toMatch(/secret-marker/);
    return `${response.status} ${text}`;
  };
  const client = () => resolveLinearClient(db, dir, env);
  const stored = async () => {
    const { clientId, clientSecret, reconnect } = await client();
    return { clientId, clientSecret, reconnect };
  };
  const linear = { secret: "old-secret-marker", refreshes: 0 };
  const fetch = async (_input: string | URL | Request, init?: RequestInit) => {
    const body = new URLSearchParams(String(init?.body));
    if (body.get("client_secret") !== linear.secret) return new Response("{}", { status: 401 });
    const token = `access-${++linear.refreshes}`;
    return Response.json({ access_token: token, refresh_token: `refresh-${linear.refreshes}` });
  };
  const onboarding = createBrowserOnboarding({
    ...{ db, home, origin: "https://paws.test", clientId: null, clientSecret: null, client },
    ...{ expectedOrganizationId: "org", reconnect: true, installed: () => {} },
  });
  const signIn = async () => {
    const response = await onboarding(new Request("https://paws.test/auth/linear"));
    const location = new URL(response.headers.get("location") ?? "https://none");
    return `${response.status} ${location.searchParams.get("client_id")}`;
  };
  return { db, dir, audits, call, client, stored, linear, fetch, signIn };
}

test("a rotated client secret refreshes the token after the old one is revoked, with no restart", async () => {
  const { db, dir, audits, call, client, stored, linear, fetch, signIn } = await instance();
  const token = { accessToken: "a", refreshToken: "r", expiresAtMs: 0, scope: null };
  await writeStoredToken(db, dir, { ...token, actor: "app" });
  const live = await createLinearAuth({
    ...{ db, secretsDir: dir, clientId: null, clientSecret: null, client, fetch },
  });
  expect([await live.forceRefresh(), await signIn()]).toEqual(["access-1", "303 old-client"]);
  expect(await call({ clientSecret: " new-secret-marker " })).toBe(
    '200 {"rotated":true,"reconnectRequired":false}',
  );
  linear.secret = "new-secret-marker";
  expect([await live.forceRefresh(), await signIn()]).toEqual(["access-2", "303 old-client"]);
  expect(await stored()).toEqual({
    ...{ clientId: "old-client", clientSecret: "new-secret-marker", reconnect: false },
  });
  expect(audits).toEqual(["settings.linear_client: Rotated the Linear client secret"]);
});

test("a rotated client ID marks Linear as needing reconnect and signs in with the new ID", async () => {
  const { audits, call, stored, signIn } = await instance();
  expect(await call({ clientId: "new-client", clientSecret: "new-secret-marker" })).toBe(
    '200 {"rotated":true,"reconnectRequired":true,"message":"Reconnect Linear to finish."}',
  );
  expect(await call({ clientSecret: "next-secret-marker" })).toMatch(/"reconnectRequired":true/);
  expect(await stored()).toEqual({
    ...{ clientId: "new-client", clientSecret: "next-secret-marker", reconnect: true },
  });
  expect(await signIn()).toBe("303 new-client");
  expect(audits).toEqual([
    "settings.linear_client: Rotated the Linear client ID and secret",
    "settings.linear_client: Rotated the Linear client secret",
  ]);
});

test("a member, a missing CSRF token, a bad body or an environment-set client changes nothing", async () => {
  const member = await instance();
  const body = { clientId: "new-client", clientSecret: "new-secret-marker" };
  const refused = [
    await member.call(body, "member"),
    await member.call(body, "admin", "wrong"),
    await member.call({ clientId: "has space", clientSecret: "new-secret-marker" }),
    await member.call({ clientId: "new-client" }),
  ];
  expect(refused.map((text) => text.slice(0, 3))).toEqual(["403", "403", "400", "400"]);
  const old = { clientId: "old-client", clientSecret: "old-secret-marker", reconnect: false };
  expect([member.audits, await member.stored()]).toEqual([[], old]);
  for (const variable of ["LINEAR_CLIENT_ID", "LINEAR_CLIENT_SECRET"]) {
    const environment = await instance({ [variable]: "env-value" });
    expect(await environment.call(body)).toMatch(
      new RegExp(`^409 .*Set by environment variable ${variable}`),
    );
    expect(environment.audits).toEqual([]);
  }
  const pinned = await instance({ LINEAR_APP_USER_ID: "app-user" });
  expect(await pinned.call(body)).toMatch(/^409 .*LINEAR_APP_USER_ID; a new client ID/);
  expect(await pinned.call({ clientSecret: "new-secret-marker" })).toMatch(/^200 /);
});
