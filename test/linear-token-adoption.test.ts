import { afterEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  copyLinearStateToPluginSteps,
  issueSourceInstallSteps,
  issueSourceValueSteps,
} from "../src/db";
import {
  createLinearAuth,
  LINEAR_ACTOR,
  LINEAR_APP_SCOPES,
  LINEAR_INSTALL_STATE,
  readStoredToken,
  writeStoredToken,
} from "../src/linear";
import {
  adoptLinearCredential,
  linearAdoptionChecks,
  linearCredentialAuth,
} from "../src/source-wiring";
import { tempHome } from "./helpers";
import { sqlRun, tempStore } from "./pglite";

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const HOUR = 60 * 60 * 1000;

function fakeLinear(organizationId = "org-1") {
  const calls = { refreshes: [] as string[] };
  let issued = 0;
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === "https://api.linear.app/oauth/token") {
      calls.refreshes.push(new URLSearchParams(String(init?.body)).get("refresh_token") ?? "");
      issued += 1;
      return Response.json({
        access_token: `install-access-${issued}`,
        refresh_token: `install-refresh-${issued}`,
        expires_in: 3600,
        scope: LINEAR_APP_SCOPES,
      });
    }
    if (url !== "https://api.linear.app/graphql") return new Response(null, { status: 404 });
    return Response.json({
      data: {
        viewer: { id: "app-user", app: true, organization: { id: organizationId, name: "One" } },
      },
    });
  };
  return { fetch, calls };
}

async function setup(options: { organizationId?: string; token?: boolean } = {}) {
  const { db, close } = await tempStore();
  closers.push(close);
  const secretsDir = join(tempHome(), "secrets");
  mkdirSync(secretsDir, { recursive: true });
  let clock = 1_000_000;
  const now = () => clock;
  await sqlRun(
    db,
    `INSERT INTO workspace (id, linear_organization_id, name, created_at) VALUES ('ws-1', 'org-1', 'One', 1)`,
  );
  if (options.token !== false)
    await writeStoredToken(db, secretsDir, {
      accessToken: "old-access",
      refreshToken: "old-refresh",
      expiresAtMs: clock + HOUR,
      scope: LINEAR_APP_SCOPES,
      actor: LINEAR_ACTOR,
    });
  const installId = await db.transaction((q) => copyLinearStateToPluginSteps(q, "ws-1", clock));
  const linear = fakeLinear(options.organizationId);
  const sealed = new Map<string, string>();
  const input = {
    db,
    secretsDir,
    secrets: {
      seal: (name: string, value: string) => (sealed.set(name, value), name),
      open: (name: string) => sealed.get(name) ?? "",
    },
    env: {},
    client: async () => ({ clientId: "client", clientSecret: "secret" }),
    fetch: linear.fetch,
    now,
  };
  const auth = { db, secretsDir, clientId: "client", clientSecret: "secret", fetch: linear.fetch };
  const old = await createLinearAuth({ ...auth, now });
  const token = () => sealed.get(`issue-source:${installId}:${LINEAR_INSTALL_STATE.token}`);
  return {
    ...{ db, input, old, auth, linear },
    installToken: () => (token() === undefined ? null : JSON.parse(token()!)),
    advance: (ms: number) => (clock += ms),
    value: (key: string) => db.run((q) => issueSourceValueSteps(q, installId!, "value", key)),
  };
}

test("the old Linear sign-in moves into the workspace's Linear install once", async () => {
  const env = await setup();
  const install = await env.db.run((q) => issueSourceInstallSteps(q, "ws-1", "linear"));
  expect(install?.state).toBe("connected");

  expect(await adoptLinearCredential({ ...env.input, old: env.old })).toEqual({ kind: "moved" });

  expect(env.installToken()).toMatchObject({
    accessToken: "old-access",
    refreshToken: "old-refresh",
  });
  expect((await env.value(LINEAR_INSTALL_STATE.ownToken))?.value).toBe(true);
  expect((await env.value(LINEAR_INSTALL_STATE.installation))?.value).toEqual({
    organizationId: "org-1",
    organizationName: "One",
    appUserId: "app-user",
  });
  expect(await adoptLinearCredential({ ...env.input, old: env.old })).toEqual({ kind: "done" });
  expect(env.linear.calls.refreshes).toEqual([]);
});

test("after the move, old readers refresh through the install and the old row stays as it was", async () => {
  const env = await setup();
  await adoptLinearCredential({ ...env.input, old: env.old });
  const shared = linearCredentialAuth(env.input, env.old);

  expect(await shared.ensureFresh()).toBe("old-access");
  env.advance(2 * HOUR);
  expect(await shared.ensureFresh()).toBe("install-access-1");

  expect(env.linear.calls.refreshes).toEqual(["old-refresh"]);
  expect(env.installToken()).toMatchObject({
    refreshToken: "install-refresh-1",
  });
  expect((await readStoredToken(env.db, env.input.secretsDir))?.refreshToken).toBe("old-refresh");
  await expect(env.old.forceRefresh()).rejects.toThrow();
  expect(env.linear.calls.refreshes).toEqual(["old-refresh"]);
});

test("a reader that has not seen the move yet finds it when the old refresh is closed", async () => {
  const env = await setup();
  const shared = linearCredentialAuth(env.input, env.old);
  expect(await shared.ensureFresh()).toBe("old-access");
  await adoptLinearCredential({ ...env.input, old: env.old });

  expect(await shared.forceRefresh()).toBe("install-access-1");
  expect(env.linear.calls.refreshes).toEqual(["old-refresh"]);
});

test("two starts at once move the sign-in a single time", async () => {
  const env = await setup();
  const wait = async () => {};
  const results = await Promise.all([
    adoptLinearCredential({ ...env.input, old: env.old, wait }),
    adoptLinearCredential({ ...env.input, old: env.old, wait }),
  ]);

  expect(results.map((result) => result.kind).sort()).toEqual(["done", "moved"]);
  expect(env.linear.calls.refreshes).toEqual([]);
});

test("a sign-in for an organization no workspace uses stays where it is and Doctor names it", async () => {
  const env = await setup({ organizationId: "org-9" });
  const result = await adoptLinearCredential({ ...env.input, old: env.old });

  expect(result).toEqual({ kind: "mismatch", organizationId: "org-9" });
  expect(await env.value(LINEAR_INSTALL_STATE.ownToken)).toBeUndefined();
  expect(env.installToken()).toBeNull();
  expect(linearAdoptionChecks(result)).toEqual([
    expect.objectContaining({ name: "linear-token", ok: false }),
  ]);
  expect(linearAdoptionChecks({ kind: "moved" })).toEqual([]);
});

test("a sign-in from Linear environment tokens moves the same way", async () => {
  const env = await setup({ token: false });
  expect(await adoptLinearCredential({ ...env.input, old: env.old })).toEqual({ kind: "none" });
  const bootstrapped = await createLinearAuth({ ...env.auth, bootstrapAccessToken: "env-access" });

  expect(await adoptLinearCredential({ ...env.input, old: bootstrapped })).toEqual({
    kind: "moved",
  });
  expect(env.installToken()).toMatchObject({ accessToken: "env-access", refreshToken: null });
});

test("after the move, a revoked Linear app stops every old reader", async () => {
  const env = await setup();
  await adoptLinearCredential({ ...env.input, old: env.old });
  let allowed = true;
  const isAuthorized = async () => allowed;
  const shared = linearCredentialAuth({ ...env.input, isAuthorized }, env.old);
  expect(await shared.ensureFresh()).toBe("old-access");

  allowed = false;
  await expect(shared.assertAuthorized!()).rejects.toThrow("Linear app access was revoked");
  await expect(shared.ensureFresh()).rejects.toThrow("Linear app access was revoked");
  await expect(shared.forceRefresh()).rejects.toThrow("Linear app access was revoked");
  expect(env.linear.calls.refreshes).toEqual([]);
});

test("after the move, a refresh that Linear refuses asks for a reconnect", async () => {
  const env = await setup();
  await adoptLinearCredential({ ...env.input, old: env.old });
  const errors: Error[] = [];
  const fetch = async () => Response.json({ error: "invalid_grant" }, { status: 400 });
  const shared = linearCredentialAuth(
    { ...env.input, fetch, onReconnect: (error) => errors.push(error) },
    env.old,
  );

  env.advance(2 * HOUR);
  await expect(shared.ensureFresh()).rejects.toThrow("Linear refused the token refresh");
  expect(errors).toHaveLength(1);
});
