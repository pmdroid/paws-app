import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  linearSignInAuth,
  migratedHome,
  saveLinearSignIn,
  storeHomeLinearToken,
  tempHome,
  withHomeStore,
} from "./helpers";
import { copyMigratedPglite } from "./pglite";
import { seed } from "./pglite-fixtures";
import { copyLinearStateToPluginSteps, openPawsStore, type Db } from "../src/db";
import { createLinearReconnect } from "../src/onboarding";
import {
  createLinearClient,
  createLinearIssueLifecycle,
  currentLinearSignInSteps,
  linearNeedsReconnect,
  linearSignInSecrets,
  saveLinearSignInSteps,
} from "../src/linear";
import { startPaws, type PawsProcess } from "../src/index";

const signedIn = (db: Db, secretsDir: string) =>
  db.run((q) => currentLinearSignInSteps(q, secretsDir));

const cleanup: (() => Promise<void> | void)[] = [];
const realFetch = globalThis.fetch;
afterEach(async () => {
  globalThis.fetch = realFetch;
  for (const close of cleanup.splice(0).reverse()) await close();
});

const stale = {
  accessToken: "fake-stale-access",
  refreshToken: "fake-stale-refresh",
  expiresAtMs: 0,
  scope: "read,write",
  actor: "app" as const,
};
const failingRefresh = (status = 400) =>
  Object.assign(
    async (input: string | URL | Request) => {
      if (
        String(input instanceof Request ? input.url : input) ===
        "https://api.linear.app/oauth/token"
      )
        return status === 0
          ? Promise.reject(new DOMException("Refresh timed out", "TimeoutError"))
          : Response.json({ error: "invalid_grant" }, { status });
      if (String(input instanceof Request ? input.url : input) === "https://api.linear.app/graphql")
        return Response.json({ errors: [{ message: "Authentication required" }] }, { status: 401 });
      throw new Error("Offline request must not run");
    },
    { preconnect: () => undefined },
  );

async function start(home: string): Promise<PawsProcess> {
  const cert = join(home, "server.crt");
  const key = join(home, "server.key");
  const generated = Bun.spawnSync(
    [
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-config",
      "/dev/null",
      "-addext",
      "subjectAltName=DNS:localhost,IP:127.0.0.1",
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  expect(generated.exitCode).toBe(0);
  const paws = await startPaws({
    PAWS_HOME: home,
    PAWS_HOST: "127.0.0.1",
    PAWS_PORT: "0",
    PAWS_PUBLIC_DASHBOARD: "1",
    PAWS_PUBLIC_URL: "https://localhost:8787",
    PAWS_TLS_KEY_PATH: key,
    PAWS_TLS_CERT_PATH: cert,
    LINEAR_CLIENT_ID: "fixture-client",
    LINEAR_CLIENT_SECRET: "fixture-client-secret",
    LINEAR_ORGANIZATION_ID: "org",
  });
  cleanup.push(() => paws.stop());
  return paws;
}

async function expectReconnecting(paws: PawsProcess) {
  await paws.ready;
  expect(await paws.store.run((q) => q.all(q.orm.select().from(q.t.instance)))).not.toHaveLength(0);
  const session = await paws.server.fetch(new Request("https://localhost:8787/api/auth/session"));
  expect(await session.json()).toMatchObject({ onboarding: true, reconnect: true });
  expect((await paws.server.fetch(new Request("https://localhost:8787/auth/linear"))).status).toBe(
    303,
  );
  const overview = await paws.server.fetch(new Request("https://localhost:8787/api/overview"));
  expect(overview.status).toBe(401);
  expect(((await overview.json()) as { error: string }).error).toContain(
    "Linear needs reconnecting",
  );
  const settings = await paws.server.fetch(
    new Request("https://localhost:8787/dashboard/settings"),
  );
  expect(settings.status).toBe(200);
}

test("a stored Linear credential that cannot refresh starts Paws in reconnect mode, on every start", async () => {
  const home = await migratedHome();
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  await storeHomeLinearToken(home, stale);
  globalThis.fetch = failingRefresh();
  const first = await start(home);
  await expectReconnecting(first);
  await first.stop();
  await expectReconnecting(await start(home));
});

test.each([400, 401, 503, 0])("rejected access token with refresh failure %i", async (status) => {
  const home = await migratedHome();
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  await storeHomeLinearToken(home, { ...stale, expiresAtMs: Date.now() + 3_600_000 });
  await withHomeStore(home, (db) =>
    seed(db, (q) =>
      q.orm.insert(q.t.linearAppRevocation).values({
        organizationId: "other-org",
        oauthClientId: "fixture-client",
        revokedAt: 1,
      }),
    ),
  );
  globalThis.fetch = failingRefresh(status);
  const paws = await start(home);
  if (status === 400 || status === 401) await expectReconnecting(paws);
  else {
    const response = await paws.server.fetch(
      new Request("https://localhost:8787/api/auth/session"),
    );
    expect(await response.json()).not.toMatchObject({ reconnect: true });
  }
});

test("reconnecting after Linear refused the refresh stores the new credential and Linear reads resume", async () => {
  const home = tempHome();
  const secretsDir = join(home, "secrets");
  const pgliteDir = join(home, "pglite");
  await copyMigratedPglite(pgliteDir);
  const open = await openPawsStore({ url: null, pgliteDir });
  cleanup.push(() => open.close());
  const db = open.store;
  await saveLinearSignIn(db, secretsDir, stale);
  const failing = linearSignInAuth(db, secretsDir, { fetch: failingRefresh() });
  const refused = await failing.ensureFresh().then(
    () => null,
    (error: unknown) => error,
  );
  expect(linearNeedsReconnect(refused)).toBe(true);

  let authorized = false;
  const queries: string[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) === "https://api.linear.app/oauth/token")
      throw new Error("The new credential needs no refresh.");
    queries.push(String(init?.body));
    return Response.json({
      data: {
        viewer: { id: "app" },
        issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
        comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
        agentActivities: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
      },
    });
  };
  const lifecycle = createLinearIssueLifecycle(
    createLinearClient({
      auth: linearSignInAuth(db, secretsDir, { isAuthorized: async () => authorized, fetch }),
      fetch,
    }),
  );
  await expect(lifecycle.inspect("issue")).rejects.toThrow();
  expect(queries).toEqual([]);

  const next = {
    ...stale,
    accessToken: "fake-new-access",
    refreshToken: "fake-new-refresh",
    expiresAtMs: Date.now() + 3_600_000,
  };
  const reconnect = await createLinearReconnect({
    fetch: async () =>
      Response.json({ data: { viewer: { id: "app", app: true, organization: { id: "org" } } } }),
  })(db, home);
  expect(await reconnect.complete({ clientId: "client", token: next })).toBe(true);
  expect(await signedIn(db, secretsDir)).toMatchObject(next);

  authorized = true;
  await lifecycle.inspect("issue").catch(() => null);
  expect(queries).not.toEqual([]);
  expect(await signedIn(db, secretsDir)).toMatchObject(next);
});

test("startup with the Linear sign-in only in the install skips onboarding", async () => {
  const home = await migratedHome();
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const secretsDir = join(home, "secrets");
  await withHomeStore(home, async (db) => {
    await db.run((q) =>
      q.exec(
        q.orm
          .insert(q.t.workspace)
          .values({ id: "ws", linearOrganizationId: "org", name: "Org", createdAt: 1 }),
      ),
    );
    await db.transaction(function* (q) {
      const installId = yield* copyLinearStateToPluginSteps(q, "ws", 1);
      yield* saveLinearSignInSteps(q, {
        installId: installId!,
        token: { ...stale, expiresAtMs: Date.now() + 3_600_000 },
        installation: { organizationId: "org", organizationName: "Org", appUserId: "app" },
        secrets: linearSignInSecrets(secretsDir),
        now: 1,
      });
    });
  });
  globalThis.fetch = Object.assign(
    async () =>
      Response.json({
        data: { viewer: { id: "app", app: true, organization: { id: "org", name: "Org" } } },
      }),
    { preconnect: () => undefined },
  );
  const paws = await start(home);
  await paws.ready;
  const session = await paws.server.fetch(new Request("https://localhost:8787/api/auth/session"));
  expect(await session.json()).not.toMatchObject({ onboarding: true });
});
