import { openStoreWithAgents } from "./agent-facts";
import { mockGitHubSignInFetch } from "./fixtures/github-sign-in";
import { mkdirSync } from "node:fs";
import { createHmac, randomBytes } from "node:crypto";
import { refreshStoredSecrets, useDatabaseSecrets } from "../src/credentials";
import { secretRowsSteps, secretVersionsSteps, writeSecretSteps } from "../src/db";
import {
  gitHubWebhookSecrets,
  loadGitHubAppCredentials,
  saveGitHubAppFields,
  saveGitHubWebhookSecrets,
} from "../src/config";
import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { count as countRows, eq, sql } from "drizzle-orm";
import {
  createRepositorySetup,
  gitHubUserSignIn,
  createGitHubStatusCache,
  createHostedGitHubConnect,
  createInstallationRepositoryCache,
  startServer,
  type GitHubStatusCache,
  type InstallationRepositoryCache,
} from "../src/server";
import { createCodeHostContext, createWorkspaceGitHubActivation } from "../src/auth";
import type { HostRepositorySetup } from "../src/plugins";
import {
  createGitHubCodeHost,
  createGitHubRepositorySetup,
  createGitHubSetupCalls,
} from "../packages/plugin-github/src/host";
import {
  consumeWorkspaceBootstrap,
  deleteWorkspaceSession,
  putWorkspaceUser,
  recordGitHubDelivery,
  replaceWorkspaceRepositories,
  syncWorkspaceMember,
  type Db,
  type Q,
} from "../src/db";
import {
  createWorkspaceAccess,
  issueWorkspaceBootstrap,
  issueWorkspaceSession,
  workspaceTokenHash,
  WORKSPACE_COOKIE,
} from "../src/workspace";
import {
  createFetchGitHubClient,
  INSTALLATION_PERMISSIONS,
} from "../packages/plugin-github/src/github";
import { handleCodeHostWebhook } from "../src/server/code-host-webhook";
import { gitHubHost } from "./github-host";
import { copyMigratedPglite, tempStore } from "./pglite";

const key = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey;

const PLUGIN_PAGE = "/workspace/plugins/code-host/github";
const rows = <R>(db: Db, query: (q: Q) => PromiseLike<R[]>) => db.run((q) => q.all(query(q)));
const write = (db: Db, query: (q: Q) => PromiseLike<unknown>) => db.run((q) => q.exec(query(q)));
const oauthCount = async (db: Db) =>
  (await rows(db, (q) => q.orm.select({ n: countRows() }).from(q.t.workspaceGithubOauth)))[0]!.n;
const connectionCount = async (db: Db) =>
  (await rows(db, (q) => q.orm.select({ n: countRows() }).from(q.t.workspaceGithubConnection)))[0]!
    .n;
const repositoryCount = async (db: Db) =>
  (await rows(db, (q) => q.orm.select({ n: countRows() }).from(q.t.workspaceRepository)))[0]!.n;
const connection = async (db: Db) =>
  (await rows(db, (q) => q.orm.select().from(q.t.workspaceGithubConnection)))[0];
const demote = (db: Db, userId: string) =>
  write(db, (q) =>
    q.orm
      .update(q.t.workspaceMember)
      .set({ role: "member" })
      .where(eq(q.t.workspaceMember.userId, userId)),
  );
const refuseActivation = async (db: Db) => {
  await db.orm.execute(
    sql.raw(
      "CREATE FUNCTION refuse_activation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic rollback'; END $$",
    ),
  );
  await db.orm.execute(
    sql.raw(
      "CREATE TRIGGER refuse_activation BEFORE UPDATE ON workspace_github_connection FOR EACH ROW EXECUTE FUNCTION refuse_activation()",
    ),
  );
};
const secretWrites = async (db: Db, refused: boolean) => {
  for (const statement of refused
    ? [
        "CREATE FUNCTION refuse_secret() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic secret refusal'; END $$",
        "CREATE TRIGGER refuse_secret BEFORE INSERT OR UPDATE ON secret FOR EACH ROW EXECUTE FUNCTION refuse_secret()",
      ]
    : ["DROP TRIGGER refuse_secret ON secret", "DROP FUNCTION refuse_secret()"])
    await db.orm.execute(sql.raw(statement));
};
const clearRepositories = (db: Db) => write(db, (q) => q.orm.delete(q.t.workspaceRepository));

async function fixture({
  onDisk = false,
  configured = true,
}: { onDisk?: boolean; configured?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), "paws-hosted-app-"));
  if (configured)
    await saveGitHubAppFields(home, {
      appId: "99",
      clientId: "Iv1.fake",
      clientSecret: "scripted-client-secret",
      privateKeyPem: key,
      webhookSecret: "hook",
    });
  const pgliteDir = join(home, "pglite");
  let database: { close(): Promise<void> };
  let db: Db;
  if (onDisk) {
    await copyMigratedPglite(pgliteDir);
    const opened = await openStoreWithAgents({ url: null, pgliteDir });
    database = opened;
    db = opened.store;
  } else {
    const pooled = await tempStore();
    database = pooled;
    db = pooled.db;
  }
  let now = Date.now();
  await putWorkspaceUser(db, {
    id: "owner",
    linearUserId: "owner",
    name: "owner",
    email: "owner@example.invalid",
  });
  await consumeWorkspaceBootstrap(db, {
    id: "ws",
    organizationId: "org",
    name: "Workspace",
    userId: "owner",
    tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "org", now)),
    now,
  });
  for (const role of ["admin", "member"] as const) {
    await putWorkspaceUser(db, {
      id: role,
      linearUserId: role,
      name: role,
      email: `${role}@example.invalid`,
    });
    await syncWorkspaceMember(db, {
      workspaceId: "ws",
      userId: role,
      role,
      active: true,
      teamIds: ["team"],
      now,
    });
  }
  await replaceWorkspaceRepositories(db, {
    workspaceId: "ws",
    actorId: "owner",
    repositories: [{ repository: "acme/widgets", teamId: "team" }],
    now,
  });
  const sessions: Record<string, Awaited<ReturnType<typeof issueWorkspaceSession>>> = {};
  for (const role of ["owner", "admin", "member"])
    sessions[role] = await issueWorkspaceSession(db, {
      workspaceId: "ws",
      userId: role,
      now,
    });
  const calls: { path: string; body: string }[] = [];
  let hold: Promise<void> | undefined;
  let beforeInstallation: (() => Promise<void>) | undefined;
  let installationStatus = 200;
  let appStatus = 200;
  let tokenGate: ((inFlight: number) => Promise<void>) | undefined;
  let tokensInFlight = 0;
  let maxTokensInFlight = 0;
  let catalogPages: boolean | "duplicate" = false;
  let catalogPermissions: unknown = INSTALLATION_PERMISSIONS;
  const hook = {
    status: 200,
    secrets: [] as string[],
    before: undefined as (() => Promise<void>) | undefined,
  };
  const github = {
    repoStatus: 200,
    listTokenStatus: 201,
    listStatus: 200,
    installationId: 22,
    suspended: false,
    /* Why: A repository whose installation still has older permissions than the App asks for. */
    granted: {} as Record<string, object>,
    installed: [
      { id: 1, full_name: "acme/widgets", private: true },
      { id: 4, full_name: "acme/old", archived: true },
    ] as Record<string, unknown>[],
  };
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(providerRequest) {
      const url = new URL(providerRequest.url);
      const body = await providerRequest.text();
      calls.push({ path: url.pathname, body });
      if (url.pathname === "/login/oauth/access_token") {
        await hold;
        return Response.json({ access_token: "scripted-user-token" });
      }
      if (url.pathname === "/user/installations")
        return Response.json({
          total_count: 1,
          installations: [
            {
              id: 22,
              app_id: 99,
              account: { login: "acme" },
              permissions: catalogPermissions,
            },
          ],
        });
      if (url.pathname === "/user/installations/22/repositories" && catalogPages) {
        const page = Number(url.searchParams.get("page"));
        const offset = page === 1 || catalogPages === "duplicate" ? 0 : 100;
        const count = page === 1 ? 100 : 1;
        return Response.json({
          total_count: 101,
          repositories: Array.from({ length: count }, (_, index) => ({
            id: offset + index + 1,
            full_name: `acme/widget${offset + index}`,
            permissions: { admin: true, pull: true },
          })),
        });
      }
      if (url.pathname === "/user/installations/22/repositories")
        return Response.json({
          total_count: 3,
          repositories: [
            {
              id: 1,
              full_name: "acme/widgets",
              private: true,
              permissions: { admin: true, pull: true },
            },
            {
              id: 2,
              full_name: "other/private",
              permissions: { admin: false },
            },
            {
              id: 3,
              full_name: "acme/gadgets",
              permissions: { admin: false, pull: true },
            },
          ],
        });
      if (url.pathname === "/user") return Response.json({ id: 7, login: "installer" });
      if (url.pathname === "/app" && appStatus !== 200)
        return Response.json(
          { message: "A JSON web token could not be decoded" },
          { status: appStatus },
        );
      if (url.pathname === "/app")
        return Response.json({
          id: 99,
          client_id: "Iv1.fake",
          slug: "fixture-paws",
        });
      if (/^\/repos\/acme\/[^/]+\/installation$/.test(url.pathname)) {
        await beforeInstallation?.();
        return Response.json(
          {
            id: github.installationId,
            app_id: 99,
            suspended_at: github.suspended ? "2026-11-13T00:00:00Z" : null,
            permissions: github.granted[url.pathname.split("/")[3]!] ?? INSTALLATION_PERMISSIONS,
          },
          { status: installationStatus },
        );
      }
      if (/^\/repos\/acme\/(widgets|gadgets)$/.test(url.pathname))
        return Response.json(
          { permissions: { admin: false, pull: true } },
          { status: github.repoStatus },
        );
      if (url.pathname === "/installation/repositories" && github.listStatus !== 200)
        return new Response(null, { status: github.listStatus });
      if (url.pathname === "/installation/repositories")
        return Response.json({
          total_count: github.installed.length,
          repositories: github.installed.map((entry) => ({
            ...entry,
            name: String(entry.full_name).split("/")[1],
            owner: { login: "acme" },
            clone_url: `https://github.com/${String(entry.full_name)}.git`,
            default_branch: "main",
          })),
        });
      if (url.pathname === "/app/installations/22/access_tokens" && !body.includes("repositories"))
        return Response.json(
          {
            token: "scripted-list-token",
            expires_at: new Date(Date.now() + 3600000).toISOString(),
            permissions: { metadata: "read" },
          },
          { status: github.listTokenStatus },
        );
      if (url.pathname === "/app/installations/22/access_tokens") {
        const name = (JSON.parse(body) as { repositories: string[] }).repositories[0];
        maxTokensInFlight = Math.max(maxTokensInFlight, ++tokensInFlight);
        await tokenGate?.(tokensInFlight);
        tokensInFlight--;
        return Response.json(
          {
            token: "scripted-installation-token",
            expires_at: new Date(Date.now() + 3600000).toISOString(),
            repository_selection: "selected",
            repositories: [{ name, full_name: `acme/${name}` }],
            permissions: INSTALLATION_PERMISSIONS,
          },
          { status: 201 },
        );
      }
      if (url.pathname === "/app/hook/config" && providerRequest.method === "PATCH") {
        await hook.before?.();
        hook.secrets.push((JSON.parse(body) as { secret: string }).secret);
        return Response.json({ content_type: "json", secret: "********" }, { status: hook.status });
      }
      return new Response(null, { status: 404 });
    },
  });
  const scriptedFetch = ((url, init) =>
    fetch(
      `http://127.0.0.1:${provider.port}${new URL(String(url)).pathname}${new URL(String(url)).search}`,
      init,
    )) as typeof fetch;
  const plugin = createGitHubCodeHost({ client: createFetchGitHubClient(scriptedFetch) });
  const context = () =>
    createCodeHostContext({
      db,
      home,
      now: () => now,
    });
  const installations = () =>
    createInstallationRepositoryCache({
      read: (found, call) => plugin.host(context(), found).repositories(call),
      now: () => now,
    });
  const handler = (cache?: GitHubStatusCache) =>
    createHostedGitHubConnect({
      store: db,
      home,
      origin: "https://paws.example",
      now: () => now,
      fetch: scriptedFetch,
      github: createGitHubSetupCalls(scriptedFetch),
      repositories: createGitHubRepositorySetup(scriptedFetch),
      page: PLUGIN_PAGE,
      cache,
    });
  function request(role: string, url: string, init: RequestInit = {}) {
    return new Request(url, {
      ...init,
      headers: {
        cookie: `${WORKSPACE_COOKIE}=${sessions[role]!.token}`,
        ...init.headers,
      },
    });
  }
  async function begin(role = "owner") {
    const response = await handler()(
      request(role, "https://paws.example/api/workspaces/github-connect", {
        method: "POST",
        headers: {
          origin: "https://paws.example",
          "x-paws-csrf": sessions[role]!.session.csrfToken,
        },
        body: JSON.stringify({ installationId: "22" }),
      }),
    );
    if (response?.status !== 200) throw new Error(`Start ${response?.status}`);
    const data = (await response.json()) as { authorizationUrl: string };
    const authorize = new URL(data.authorizationUrl);
    const callback = new URL(authorize.searchParams.get("redirect_uri")!);
    callback.searchParams.set("state", authorize.searchParams.get("state")!);
    callback.searchParams.set("code", "scripted-code");
    return { authorize, callback };
  }
  return {
    home,
    plugin,
    context,
    calls,
    github,
    hook,
    sessions,
    begin,
    handler,
    installations,
    setup: (cache?: GitHubStatusCache, listed: InstallationRepositoryCache = installations()) =>
      createRepositorySetup({
        cache,
        installations: listed,
        vmProviders: async () => ["host"],
        host: {
          label: "GitHub",
          repositorySetup: createGitHubRepositorySetup(scriptedFetch),
        },
        signIn: gitHubUserSignIn(scriptedFetch),
        page: PLUGIN_PAGE,
        store: db,
        home,
        origin: "https://paws.example",
        now: () => now,
        teams: async () => [{ id: "team", name: "Engineering", key: "ENG" }],
      }),
    request,
    get db() {
      return db;
    },
    clock: () => now,
    advance(ms: number) {
      now += ms;
    },
    setCatalogPages(value: boolean | "duplicate") {
      catalogPages = value;
    },
    setCatalogPermissions(value: unknown) {
      catalogPermissions = value;
    },
    setTokenGate(value: (inFlight: number) => Promise<void>) {
      tokenGate = value;
    },
    get maxTokensInFlight() {
      return maxTokensInFlight;
    },
    setAppStatus(value: number) {
      appStatus = value;
    },
    setInstallationStatus(value: number) {
      installationStatus = value;
    },
    setBeforeInstallation(value: (() => Promise<void>) | undefined) {
      beforeInstallation = value;
    },
    setHold(value: Promise<void>) {
      hold = value;
    },
    pgliteDir,
    async restart() {
      if (!onDisk) return;
      await database.close();
      const reopened = await openStoreWithAgents({ url: null, pgliteDir });
      database = reopened;
      db = reopened.store;
    },
    async close() {
      await provider.stop(true);
      await database.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test("hosted App OAuth survives restart, verifies real scripted HTTP, encrypts activation and rejects replay", async () => {
  const f = await fixture();
  try {
    const flow = await f.begin("admin");
    expect(flow.authorize.searchParams.get("redirect_uri")).toBe(
      "https://paws.example/auth/github-app/callback",
    );
    expect(flow.authorize.searchParams.get("code_challenge_method")).toBe("S256");
    await f.restart();
    const callback = await f.handler()(f.request("admin", flow.callback.href));
    expect(callback?.status).toBe(303);
    const active = await createWorkspaceGitHubActivation(f.db, f.home).resolve("acme/widgets");
    expect(active.installationId).toBe("22");
    expect(active.generation).toBe(1);
    await write(f.db, (q) =>
      q.orm.update(q.t.workspaceRepository).set({ repository: "Acme/Widgets" }),
    );
    await write(f.db, (q) =>
      q.orm.update(q.t.workspaceGithubConnection).set({ repositories: '["Acme/Widgets"]' }),
    );
    expect(
      (await createWorkspaceGitHubActivation(f.db, f.home).resolve("acme/widgets")).generation,
    ).toBe(1);
    expect((await f.handler()(f.request("admin", flow.callback.href)))?.status).toBe(403);
    const row = (await connection(f.db))!;
    const encrypted = readFileSync(
      join(f.home, "secrets", `github-connect-${row.secretId}`),
      "utf8",
    );
    expect(encrypted).not.toContain("scripted-client-secret");
    expect(encrypted).not.toContain("PRIVATE KEY");
    expect(encrypted).not.toContain("scripted-user-token");
    const exchange = new URLSearchParams(
      f.calls.find((call) => call.path === "/login/oauth/access_token")!.body,
    );
    expect(exchange.get("code_verifier")).toHaveLength(43);
  } finally {
    await f.close();
  }
});

test("concurrent admin callbacks cannot overwrite the first activated generation", async () => {
  const f = await fixture();
  try {
    const first = await f.begin();
    const second = await f.begin("admin");
    expect((await f.handler()(f.request("owner", first.callback.href)))?.status).toBe(303);
    expect((await f.handler()(f.request("admin", second.callback.href)))?.status).toBe(409);
    expect((await connection(f.db))?.generation).toBe(1);
  } finally {
    await f.close();
  }
});

for (const invalidation of ["logout", "demotion", "repositories", "session"] as const)
  test(`hosted callback refuses ${invalidation} while exchange is awaited`, async () => {
    const f = await fixture();
    try {
      const flow = await f.begin("admin");
      const gate = Promise.withResolvers<void>();
      f.setHold(gate.promise);
      const result = f.handler()(f.request("admin", flow.callback.href));
      for (
        let n = 0;
        n < 100 && !f.calls.some((call) => call.path === "/login/oauth/access_token");
        n++
      )
        await Bun.sleep(1);
      if (invalidation === "logout")
        await deleteWorkspaceSession(f.db, f.sessions.admin!.session.tokenHash);
      if (invalidation === "demotion") await demote(f.db, "admin");
      if (invalidation === "repositories")
        await replaceWorkspaceRepositories(f.db, {
          workspaceId: "ws",
          actorId: "owner",
          repositories: [],
          now: Date.now(),
        });
      if (invalidation === "session") {
        expect((await f.handler()(f.request("owner", flow.callback.href)))?.status).toBe(403);
      }
      gate.resolve();
      const response = await result;
      expect(response?.status).toBe(invalidation === "session" ? 303 : 403);
      if (invalidation !== "session") expect((await connection(f.db))?.generation).toBe(0);
    } finally {
      await f.close();
    }
  });

test("hosted connection reports missing server credentials as JSON without changing connection state", async () => {
  const f = await fixture({ configured: false });
  try {
    const handler = createHostedGitHubConnect({
      store: f.db,
      home: f.home,
      github: createGitHubSetupCalls(),
      repositories: createGitHubRepositorySetup(),
      page: PLUGIN_PAGE,
      origin: "https://paws.example",
    });
    const response = await handler(
      f.request("owner", "https://paws.example/api/workspaces/github-connect", {
        method: "POST",
        headers: {
          origin: "https://paws.example",
          "x-paws-csrf": f.sessions.owner!.session.csrfToken,
        },
        body: JSON.stringify({ installationId: "22" }),
      }),
    );
    expect(response?.status).toBe(503);
    expect(await response?.json()).toEqual({
      error: "Save the GitHub App on the GitHub page in Workspace › Plugins first.",
    });
    expect(await oauthCount(f.db)).toBe(0);
    expect(await connectionCount(f.db)).toBe(0);
    expect(f.calls).toEqual([]);
  } finally {
    await f.close();
  }
});

function automaticRequest(f: Awaited<ReturnType<typeof fixture>>, method = "POST", role = "owner") {
  return f.request(role, "https://paws.example/api/workspaces/github-connect", {
    method,
    ...(method === "POST"
      ? {
          headers: {
            origin: "https://paws.example",
            "x-paws-csrf": f.sessions[role]!.session.csrfToken,
          },
          body: "{}",
        }
      : {}),
  });
}

test("GitHub setup discovers the approved installation and exposes status without credential or ID inputs", async () => {
  const f = await fixture();
  try {
    const initial = await f.handler()(automaticRequest(f, "GET"));
    expect(await initial?.json()).toMatchObject({
      status: "needs_connection",
      canManage: true,
      requiresSignIn: false,
      repositoryCount: 1,
    });
    const start = await f.handler()(automaticRequest(f));
    expect(start?.status).toBe(200);
    const body = (await start!.json()) as { authorizationUrl: string };
    expect(JSON.stringify(body)).not.toContain("scripted-client-secret");
    expect(JSON.stringify(body)).not.toContain("PRIVATE KEY");
    const authorize = new URL(body.authorizationUrl);
    const callback = new URL(authorize.searchParams.get("redirect_uri")!);
    callback.searchParams.set("state", authorize.searchParams.get("state")!);
    callback.searchParams.set("code", "scripted-code");
    expect((await f.handler()(f.request("owner", callback.href)))?.status).toBe(303);
    const connected = await f.handler()(automaticRequest(f, "GET", "admin"));
    expect(await connected?.json()).toMatchObject({
      status: "connected",
      canManage: true,
      repositoryCount: 1,
      lastDelivery: null,
    });
    await recordGitHubDelivery(f.db, { deliveryId: "d-1", event: "check_suite" }, 5_000);
    expect(await (await f.handler()(automaticRequest(f, "GET")))?.json()).toMatchObject({
      lastDelivery: { event: "check_suite", receivedAt: 5_000 },
    });
    f.setInstallationStatus(404);
    const removed = await f.handler()(automaticRequest(f, "GET"));
    expect(await removed?.json()).toMatchObject({
      status: "needs_installation",
    });
  } finally {
    await f.close();
  }
});

test("GitHub status names the repository whose installation lacks a permission", async () => {
  const f = await fixture();
  try {
    await replaceWorkspaceRepositories(f.db, {
      workspaceId: "ws",
      actorId: "owner",
      repositories: ["acme/gadgets", "acme/widgets"].map((repository) => ({
        repository,
        teamId: "team",
      })),
      now: Date.now(),
    });
    f.github.granted["gadgets"] = { ...INSTALLATION_PERMISSIONS, checks: "read" };
    const status = await f.handler()(automaticRequest(f, "GET"));
    expect(await status?.json()).toMatchObject({
      status: "needs_access",
      repositoryCount: 2,
      withoutAccess: [{ repository: "acme/gadgets", missingPermissions: ["Checks"] }],
    });
  } finally {
    await f.close();
  }
});

/* Why: A code host that isn't GitHub. It knows its own words, sites and repositories, and nothing of GitHub's API. */
function forgeSetup(verified: string[][]): HostRepositorySetup {
  const installationUrl = "https://forge.example/apps/paws";
  const repositories = [{ repository: "acme/looms", private: true }];
  return {
    text: {
      app: "Forge connection",
      steps: {
        connect: { title: "Connect Forge", hint: "Forge lets Paws in." },
        repositories: { title: "Choose projects", hint: "Paws works on them." },
      },
      permissionsUrl: "https://forge.example/permissions",
    },
    discover: async () => ({
      installationId: "7",
      installationUrl,
      installed: true,
      withoutAccess: [],
    }),
    async verify(_app, names) {
      verified.push([...names]);
      return null;
    },
    choices: async () => ({
      installations: [{ id: "7", account: "acme", missingPermissions: [] }],
      installationId: "7",
      repositories,
      missingPermissions: [],
    }),
  };
}

test("a code host with another name offers its repositories, and Paws saves the choice with an audit entry", async () => {
  const f = await fixture();
  try {
    await clearRepositories(f.db);
    const verified: string[][] = [];
    const setup = createRepositorySetup({
      installations: f.installations(),
      vmProviders: async () => ["host"],
      host: { label: "Forge", repositorySetup: forgeSetup(verified) },
      signIn: {
        authorizationUrl: ({ state }) => `https://forge.example/authorize?state=${state}`,
        user: async () => ({ id: 7, login: "ada", token: "forge-user-token" }),
      },
      page: "/workspace/plugins/code-host/forge",
      store: f.db,
      home: f.home,
      origin: "https://paws.example",
      now: f.clock,
      teams: async () => [{ id: "team", name: "Engineering", key: "" }],
    });
    const ask = async (role: string, method = "GET", body?: object) => {
      const { csrfToken } = f.sessions[role]!.session;
      const response = await setup(
        f.request(role, "https://paws.example/api/workspaces/repository-setup", {
          method,
          headers: {
            origin: "https://paws.example",
            "content-type": "application/json",
            "x-paws-csrf": csrfToken,
          },
          ...(body && { body: JSON.stringify(body) }),
        }),
      );
      return {
        status: response!.status,
        body: (await response!.json()) as Record<string, string>,
      };
    };
    expect(await ask("member")).toEqual({
      status: 403,
      body: {
        code: "admin_required",
        error: "Ask a workspace admin to set up Forge repositories.",
      },
    });
    const { authorizationUrl } = (await ask("owner", "POST", {})).body;
    const state = new URL(authorizationUrl!).searchParams.get("state");
    const back = await setup(
      f.request("owner", `https://paws.example/auth/github-app/callback?state=${state}&code=forge`),
    );
    expect(back?.headers.get("location")).toBe(
      "https://paws.example/dashboard/workspace/plugins/code-host/forge",
    );
    const offered = await ask("owner");
    expect(offered.body).toMatchObject({
      signedIn: true,
      login: "ada",
      repositories: [{ repository: "acme/looms", private: true }],
    });
    expect(JSON.stringify(offered.body)).not.toContain("forge-user-token");
    const { setupId, installationId } = offered.body;
    const save = (repository: string) =>
      ask("owner", "PUT", {
        setupId,
        installationId,
        mappings: [{ repository, teamId: "team" }],
      });
    const refused = await save("acme/private");
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain("Forge connection");
    expect(refused.body.error).not.toContain("GitHub");
    expect((await save("acme/looms")).status).toBe(200);
    expect(verified).toEqual([["acme/looms"]]);
    expect(
      await rows(f.db, (q) =>
        q.orm
          .select({ repository: q.t.workspaceRepository.repository })
          .from(q.t.workspaceRepository),
      ),
    ).toEqual([{ repository: "acme/looms" }]);
    expect(
      await rows(f.db, (q) =>
        q.orm
          .select({ action: q.t.workspaceAccessAudit.action })
          .from(q.t.workspaceAccessAudit)
          .where(eq(q.t.workspaceAccessAudit.action, "github.connect.activated")),
      ),
    ).toHaveLength(1);
    expect(f.calls).toEqual([]);
  } finally {
    await f.close();
  }
});

test("GitHub status checks repositories concurrently and serves a minute-long cache only to signed-in callers", async () => {
  const f = await fixture();
  try {
    await f.handler()(f.request("owner", (await f.begin()).callback.href));
    const names = Array.from({ length: 10 }, (_, index) => `acme/repo${index}`);
    await replaceWorkspaceRepositories(f.db, {
      workspaceId: "ws",
      actorId: "owner",
      repositories: names.map((repository) => ({ repository, teamId: "team" })),
      now: Date.now(),
    });
    await write(f.db, (q) =>
      q.orm.update(q.t.workspaceGithubConnection).set({ repositories: JSON.stringify(names) }),
    );
    const limit = Math.min(8, names.length);
    const opened = Promise.withResolvers<void>();
    f.setTokenGate(async (inFlight) => {
      if (inFlight >= limit) opened.resolve();
      await opened.promise;
    });
    const cache = createGitHubStatusCache();
    const status = async () => (await f.handler(cache)(automaticRequest(f, "GET")))!.json();
    expect(await status()).toMatchObject({
      status: "connected",
      repositoryCount: 10,
    });
    expect(f.maxTokensInFlight).toBe(limit);
    let calls = f.calls.length;
    f.advance(59_000);
    expect(await status()).toMatchObject({
      status: "connected",
      repositoryCount: 10,
    });
    const anonymous = new Request("https://paws.example/api/workspaces/github-connect");
    expect((await f.handler(cache)(anonymous))?.status).toBe(403);
    expect(f.calls.length).toBe(calls);
    const headers = {
      origin: "https://paws.example",
      "x-paws-csrf": f.sessions.owner!.session.csrfToken,
    };
    await f.setup(cache)(
      f.request("owner", "https://paws.example/api/workspaces/repository-setup", {
        method: "PUT",
        headers,
        body: "{}",
      }),
    );
    calls = f.calls.length;
    expect(await status()).toMatchObject({ status: "connected" });
    expect(f.calls.length).toBeGreaterThan(calls);
  } finally {
    await f.close();
  }
});

test("missing installations offer a verified GitHub install URL without persisting OAuth state", async () => {
  const f = await fixture();
  try {
    f.setInstallationStatus(404);
    const response = await f.handler()(automaticRequest(f));
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({
      installationUrl: "https://github.com/apps/fixture-paws/installations/new",
    });
    expect(await oauthCount(f.db)).toBe(0);
    expect(await connectionCount(f.db)).toBe(0);
  } finally {
    await f.close();
  }
});

test("an administrator signed in hours ago can still manage the connection", async () => {
  const f = await fixture();
  try {
    f.advance(6 * 60 * 60_000);
    const response = await f.handler()(automaticRequest(f, "GET"));
    expect(response?.status).toBe(200);
    expect(await response?.json()).toMatchObject({
      canManage: true,
      requiresSignIn: false,
    });
    expect((await f.handler()(automaticRequest(f)))?.status).toBe(200);
    const member = await f.handler()(automaticRequest(f, "POST", "member"));
    expect(await member?.json()).toMatchObject({ code: "admin_required" });
  } finally {
    await f.close();
  }
});

for (const path of ["github-connect", "github-app"])
  test(`members get 403 from /api/workspaces/${path} and admins get 200`, async () => {
    const f = await fixture();
    try {
      const url = `https://paws.example/api/workspaces/${path}`;
      const member = await f.handler()(f.request("member", url));
      expect(member?.status).toBe(403);
      expect(await member?.json()).toMatchObject({ code: "admin_required" });
      expect((await f.handler()(f.request("admin", url)))?.status).toBe(200);
    } finally {
      await f.close();
    }
  });

for (const change of ["logout", "demotion", "repositories", "credentials", "expiry"] as const) {
  test(`automatic installation discovery rejects ${change} during GitHub lookup`, async () => {
    const f = await fixture();
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    try {
      f.setBeforeInstallation(async () => {
        entered.resolve();
        await released.promise;
      });
      const pending = f.handler()(automaticRequest(f));
      await entered.promise;
      if (change === "logout")
        await deleteWorkspaceSession(f.db, f.sessions.owner!.session.tokenHash);
      if (change === "demotion") await demote(f.db, "owner");
      if (change === "repositories")
        await replaceWorkspaceRepositories(f.db, {
          workspaceId: "ws",
          actorId: "owner",
          repositories: [],
          now: Date.now(),
        });
      if (change === "credentials") await saveGitHubAppFields(f.home, { clientId: "Iv1.changed" });
      if (change === "expiry") f.advance(31 * 24 * 60 * 60_000);
      released.resolve();
      const response = await pending;
      expect(response?.status).toBe(
        change === "repositories" || change === "credentials" ? 409 : 403,
      );
      expect(await oauthCount(f.db)).toBe(0);
    } finally {
      released.resolve();
      await f.close();
    }
  });
}

for (const repository of [
  "acme/..",
  "../widgets",
  "acme/widgets?x=1",
  "acme/widgets#fragment",
  "acme/widgets/extra",
]) {
  test(`automatic discovery rejects an unsafe repository before App requests: ${repository}`, async () => {
    const f = await fixture();
    try {
      await write(f.db, (q) =>
        q.orm
          .update(q.t.workspaceRepository)
          .set({ repository })
          .where(eq(q.t.workspaceRepository.workspaceId, "ws")),
      );
      const response = await f.handler()(automaticRequest(f));
      expect(response?.status).toBe(503);
      expect(f.calls).toEqual([]);
      expect(await oauthCount(f.db)).toBe(0);
    } finally {
      await f.close();
    }
  });
}

async function signInForRepositorySetup(f: Awaited<ReturnType<typeof fixture>>) {
  const response = await f.setup()(
    f.request("owner", "https://paws.example/api/workspaces/repository-setup", {
      method: "POST",
      headers: {
        origin: "https://paws.example",
        "content-type": "application/json",
        "x-paws-csrf": f.sessions.owner!.session.csrfToken,
      },
      body: "{}",
    }),
  );
  expect(response?.status).toBe(200);
  const target = new URL(
    ((await response!.json()) as { authorizationUrl: string }).authorizationUrl,
  );
  const callback = new URL(target.searchParams.get("redirect_uri")!);
  callback.searchParams.set("state", target.searchParams.get("state")!);
  callback.searchParams.set("code", "scripted-code");
  expect((await f.setup()(f.request("owner", callback.href)))?.status).toBe(303);
  return callback;
}
async function saveSetup(
  f: Awaited<ReturnType<typeof fixture>>,
  mappings: unknown = [{ repository: "acme/widgets", teamId: "team" }],
  installationId = "22",
) {
  const catalog = await f.setup()(
    f.request("owner", "https://paws.example/api/workspaces/repository-setup"),
  );
  const setupId = ((await catalog!.json()) as { setupId?: string }).setupId;
  return f.setup()(
    f.request("owner", "https://paws.example/api/workspaces/repository-setup", {
      method: "PUT",
      headers: {
        origin: "https://paws.example",
        "content-type": "application/json",
        "x-paws-csrf": f.sessions.owner!.session.csrfToken,
      },
      body: JSON.stringify({ installationId, mappings, setupId }),
    }),
  );
}
for (const permissions of [
  { contents: "write", actions: "read", metadata: "read" },
  { ...INSTALLATION_PERMISSIONS, checks: "read" },
  null,
])
  test("repository setup shows accessible repositories with missing permissions and blocks activation until approved", async () => {
    const f = await fixture();
    try {
      await clearRepositories(f.db);
      f.setCatalogPermissions(permissions);
      await signInForRepositorySetup(f);
      const response = await f.setup()(
        f.request("owner", "https://paws.example/api/workspaces/repository-setup"),
      );
      expect(response?.status).toBe(200);
      const body = (await response!.json()) as { missingPermissions: string[] };
      expect(body).toMatchObject({
        installationId: "22",
        installations: [{ id: "22", account: "acme" }],
        repositories: [
          { repository: "acme/widgets", private: true },
          { repository: "acme/gadgets", private: false },
        ],
      });
      expect(body.missingPermissions.length).toBeGreaterThan(0);
      const denied = await saveSetup(f);
      expect(denied?.status).toBe(409);
      expect(await denied!.json()).toMatchObject({
        code: "permissions_required",
      });
      expect(await repositoryCount(f.db)).toBe(0);
      expect(await connectionCount(f.db)).toBe(0);
      expect(f.calls.some((call) => call.path.endsWith("/access_tokens"))).toBe(false);
      f.setCatalogPermissions(INSTALLATION_PERMISSIONS);
      expect((await saveSetup(f))?.status).toBe(200);
    } finally {
      await f.close();
    }
  });

test("GitHub sign-in precedes repository approval and activates selected matches atomically", async () => {
  const f = await fixture({ onDisk: true });
  try {
    await clearRepositories(f.db);
    const callback = await signInForRepositorySetup(f);
    expect(await repositoryCount(f.db)).toBe(0);
    expect(await connectionCount(f.db)).toBe(0);
    expect((await f.setup()(f.request("owner", callback.href)))?.status).toBe(403);
    await f.restart();
    const catalog = await f.setup()(
      f.request("owner", "https://paws.example/api/workspaces/repository-setup"),
    );
    expect(catalog?.status).toBe(200);
    const body = await catalog!.json();
    expect(body).toMatchObject({
      signedIn: true,
      login: "installer",
      repositories: [
        { repository: "acme/widgets", private: true },
        { repository: "acme/gadgets", private: false },
      ],
      teams: [{ id: "team", name: "Engineering", key: "ENG" }],
      mappings: [],
    });
    expect(JSON.stringify(body)).not.toContain("scripted-user-token");
    expect(JSON.stringify(body)).not.toContain("PRIVATE KEY");
    const stored = readdirSync(f.pgliteDir, {
      recursive: true,
      encoding: "utf8",
    })
      .map((name) => join(f.pgliteDir, name))
      .filter((path) => statSync(path).isFile());
    expect(stored.length).toBeGreaterThan(0);
    for (const path of stored)
      expect(readFileSync(path).includes(Buffer.from("scripted-user-token"))).toBe(false);
    expect((await saveSetup(f))?.status).toBe(200);
    expect(
      await rows(f.db, (q) =>
        q.orm
          .select({
            repository: q.t.workspaceRepository.repository,
            teamId: q.t.workspaceRepository.teamId,
          })
          .from(q.t.workspaceRepository),
      ),
    ).toEqual([{ repository: "acme/widgets", teamId: "team" }]);
    expect(
      (await createWorkspaceGitHubActivation(f.db, f.home).resolve("acme/widgets")).installationId,
    ).toBe("22");
    expect(
      (await f.setup()(f.request("owner", "https://paws.example/api/workspaces/repository-setup")))
        ?.status,
    ).toBe(200);
    expect((await saveSetup(f, []))?.status).toBe(200);
    expect(await repositoryCount(f.db)).toBe(0);
  } finally {
    await f.close();
  }
});
for (const scenario of [
  "member",
  "csrf",
  "wrong-installation",
  "wrong-repository",
  "wrong-team",
  "expired",
  "demoted",
  "scope",
  "credentials",
  "rollback",
] as const) {
  test(`repository setup rejects ${scenario} without activating access`, async () => {
    const f = await fixture();
    try {
      await signInForRepositorySetup(f);
      if (scenario === "expired") f.advance(600_001);
      if (scenario === "demoted") await demote(f.db, "owner");
      if (scenario === "scope") await clearRepositories(f.db);
      if (scenario === "credentials")
        await saveGitHubAppFields(f.home, { clientSecret: "rotated-scripted-secret" });
      if (scenario === "rollback") await refuseActivation(f.db);
      let response: Response | null;
      if (scenario === "member")
        response = await f.setup()(
          f.request("member", "https://paws.example/api/workspaces/repository-setup"),
        );
      else if (scenario === "csrf")
        response = await f.setup()(
          f.request("owner", "https://paws.example/api/workspaces/repository-setup", {
            method: "PUT",
            body: "{}",
          }),
        );
      else
        response = await saveSetup(
          f,
          [
            {
              repository: scenario === "wrong-repository" ? "other/private" : "acme/widgets",
              teamId: scenario === "wrong-team" ? "other-team" : "team",
            },
          ],
          scenario === "wrong-installation" ? "999" : "22",
        );
      expect([400, 403, 409]).toContain(response!.status);
      expect(await connectionCount(f.db)).toBe(0);
      expect(await repositoryCount(f.db)).toBe(scenario === "scope" ? 0 : 1);
    } finally {
      await f.close();
    }
  });
}
test("repository setup rechecks owner authority while GitHub verification is held", async () => {
  const f = await fixture();
  try {
    await signInForRepositorySetup(f);
    f.setBeforeInstallation(() => demote(f.db, "owner"));
    expect((await saveSetup(f))?.status).toBe(403);
    expect(await connectionCount(f.db)).toBe(0);
  } finally {
    await f.close();
  }
});

test("repository choices read every user-accessible page and reject duplicate pagination", async () => {
  const f = await fixture();
  try {
    await signInForRepositorySetup(f);
    f.setCatalogPages(true);
    const response = await f.setup()(
      f.request("owner", "https://paws.example/api/workspaces/repository-setup"),
    );
    expect(response?.status).toBe(200);
    const data = (await response!.json()) as {
      repositories: { repository: string }[];
    };
    expect(data.repositories.length).toBe(101);
    expect(data.repositories[100]?.repository).toBe("acme/widget100");
    f.setCatalogPages("duplicate");
    expect(
      (await f.setup()(f.request("owner", "https://paws.example/api/workspaces/repository-setup")))
        ?.status,
    ).toBe(409);
  } finally {
    await f.close();
  }
});

const NOT_INSTALLED =
  "The GitHub App is not installed on acme/widgets, or the installation is suspended.";

test("first setup by an org member who can read saves and audits the mapping", async () => {
  const f = await fixture();
  try {
    await clearRepositories(f.db);
    await signInForRepositorySetup(f);
    expect((await saveSetup(f))?.status).toBe(200);
    expect(await repositoryCount(f.db)).toBe(1);
    expect(
      await rows(f.db, (q) =>
        q.orm
          .select({ action: q.t.workspaceAccessAudit.action })
          .from(q.t.workspaceAccessAudit)
          .where(eq(q.t.workspaceAccessAudit.action, "github.connect.activated")),
      ),
    ).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("connect accepts an org member who can read and names a repository they can't", async () => {
  const f = await fixture();
  try {
    f.github.repoStatus = 404;
    const flow = await f.begin("admin");
    const response = await f.handler()(f.request("admin", flow.callback.href));
    expect(response?.status).toBe(409);
    expect(await response!.json()).toEqual({
      error: "Your GitHub account can't read acme/widgets.",
    });
    expect((await connection(f.db))?.generation).toBe(0);
    f.github.repoStatus = 200;
    const retry = await f.begin("admin");
    expect((await f.handler()(f.request("admin", retry.callback.href)))?.status).toBe(303);
  } finally {
    await f.close();
  }
});

test("after first setup an org member who can read a repository adds it", async () => {
  const f = await fixture();
  try {
    await signInForRepositorySetup(f);
    const catalog = await f.setup()(
      f.request("owner", "https://paws.example/api/workspaces/repository-setup"),
    );
    expect(
      ((await catalog!.json()) as { repositories: { repository: string }[] }).repositories.map(
        (entry) => entry.repository,
      ),
    ).toEqual(["acme/widgets", "acme/gadgets"]);
    const saved = await saveSetup(f, [
      { repository: "acme/widgets", teamId: "team" },
      { repository: "acme/gadgets", teamId: "team" },
    ]);
    expect(saved?.status).toBe(200);
    expect(await repositoryCount(f.db)).toBe(2);
    expect(
      await rows(f.db, (q) =>
        q.orm
          .select({ action: q.t.workspaceAccessAudit.action })
          .from(q.t.workspaceAccessAudit)
          .where(eq(q.t.workspaceAccessAudit.action, "github.connect.activated")),
      ),
    ).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("after first setup a repository the user can't read is refused", async () => {
  const f = await fixture();
  try {
    await signInForRepositorySetup(f);
    f.github.repoStatus = 404;
    const refused = await saveSetup(f);
    expect(refused?.status).toBe(409);
    expect(await refused!.json()).toEqual({
      error: "Your GitHub account can't read acme/widgets.",
    });
    expect(await connectionCount(f.db)).toBe(0);
  } finally {
    await f.close();
  }
});

for (const mode of ["first setup", "after first setup"])
  for (const cause of ["suspended", "other installation"])
    test(`${mode} refuses a repository on a ${cause} installation`, async () => {
      const f = await fixture();
      try {
        if (mode === "first setup") await clearRepositories(f.db);
        await signInForRepositorySetup(f);
        if (cause === "suspended") f.github.suspended = true;
        else f.setInstallationStatus(404);
        const refused = await saveSetup(f);
        expect(refused?.status).toBe(409);
        expect(await refused!.json()).toEqual({ error: NOT_INSTALLED });
        expect(await connectionCount(f.db)).toBe(0);
      } finally {
        await f.close();
      }
    });

async function connectedWorkspace() {
  const f = await fixture();
  await clearRepositories(f.db);
  await signInForRepositorySetup(f);
  expect((await saveSetup(f))?.status).toBe(200);
  const installations = f.installations();
  const get = async (role = "admin") => {
    const response = await f.setup(
      undefined,
      installations,
    )(f.request(role, "https://paws.example/api/workspaces/repository-setup"));
    return { status: response!.status, body: (await response!.json()) as Record<string, unknown> };
  };
  const listed = async () =>
    ((await get()).body.repositories as { repository: string }[]).map((repo) => repo.repository);
  const put = (repositories: string[], expectedGeneration?: number) =>
    f.setup(
      undefined,
      installations,
    )(
      f.request("admin", "https://paws.example/api/workspaces/repository-setup", {
        method: "PUT",
        headers: {
          origin: "https://paws.example",
          "content-type": "application/json",
          "x-paws-csrf": f.sessions.admin!.session.csrfToken,
        },
        body: JSON.stringify({
          expectedGeneration,
          mappings: repositories.map((repository) => ({ repository, teamId: "team" })),
        }),
      }),
    );
  return { f, installations, get, listed, put };
}
test.each([
  ["token 404", 404, 200, 200, 200, { reconnect: { installationId: "2" } }],
  ["list 404", 201, 404, 200, 200, { reconnect: { installationId: "2" } }],
  [
    "missing installation",
    404,
    200,
    404,
    200,
    { installationUrl: "https://github.com/apps/fixture-paws/installations/new" },
  ],
  [
    "token 500",
    500,
    200,
    200,
    409,
    { error: "GitHub setup could not be completed. Refresh or sign in with GitHub again." },
  ],
] as const)(
  "stored GitHub installation recovery handles %s",
  async (_scenario, tokenStatus, listStatus, discoveryStatus, status, body) => {
    const { f, get } = await connectedWorkspace();
    try {
      const stored = await connection(f.db);
      const pending = await oauthCount(f.db);
      f.github.listTokenStatus = tokenStatus;
      f.github.listStatus = listStatus;
      f.github.installationId = 2;
      f.setInstallationStatus(discoveryStatus);
      const before = f.calls.length;

      expect(await get()).toEqual({ status, body });
      expect(await connection(f.db)).toEqual(stored);
      expect(await oauthCount(f.db)).toBe(pending);
      expect(
        f.calls.slice(before).some(({ path }) => path === "/repos/acme/widgets/installation"),
      ).toBe(tokenStatus !== 500);
    } finally {
      await f.close();
    }
  },
);

test("reconnect discovery rechecks workspace access before returning the installation", async () => {
  const { f, get } = await connectedWorkspace();
  try {
    f.github.listTokenStatus = 404;
    f.github.installationId = 2;
    f.setBeforeInstallation(() => demote(f.db, "admin"));
    expect((await get()).status).toBe(403);
    expect((await connection(f.db))?.installationId).toBe("22");
  } finally {
    await f.close();
  }
});

const gadgets = { id: 2, full_name: "acme/gadgets" };

test("after first setup an admin lists and saves cached repositories without GitHub sign-in", async () => {
  const { f, get, put } = await connectedWorkspace();
  try {
    f.github.installed.push(gadgets, { id: 5, full_name: "acme/frozen", disabled: true });
    const before = f.calls.length;
    expect(await get()).toEqual({
      status: 200,
      body: {
        signedIn: true,
        cached: true,
        generation: expect.any(Number),
        installationId: "22",
        repositories: [
          { repository: "acme/gadgets", private: false },
          { repository: "acme/widgets", private: true },
        ],
        teams: [{ id: "team", name: "Engineering", key: "ENG" }],
        mappings: [{ repository: "acme/widgets", teamId: "team" }],
        refreshedAt: expect.any(Number),
      },
    });
    expect((await put(["acme/widgets", "acme/gadgets"]))?.status).toBe(200);
    expect(await repositoryCount(f.db)).toBe(2);
    const paths = f.calls.slice(before).map((call) => call.path);
    expect(paths).toContain("/repos/acme/gadgets/installation");
    expect(paths.some((path) => /^\/(user|login)|^\/repos\/acme\/[a-z]+$/.test(path))).toBe(false);
    const member = await get("member");
    expect(member.status).toBe(403);
    expect(member.body.repositories).toBeUndefined();
    await clearRepositories(f.db);
    expect(await get()).toEqual({ status: 200, body: { signedIn: false, mappings: [] } });
    expect(await (await put(["acme/widgets"]))!.json()).toMatchObject({
      code: "signin_required",
    });
  } finally {
    await f.close();
  }
});

for (const cause of ["outside the installation", "suspended"])
  test(`after first setup a repository ${cause} is refused without a sign-in`, async () => {
    const { f, put } = await connectedWorkspace();
    try {
      if (cause === "suspended") f.github.installed.push(gadgets);
      f.github.suspended = cause === "suspended";
      const refused = await put(["acme/gadgets"]);
      expect(refused?.status).toBe(409);
      expect(await refused!.json()).toEqual({
        error: "The GitHub App is not installed on acme/gadgets, or the installation is suspended.",
      });
      expect(await repositoryCount(f.db)).toBe(1);
      expect((await connection(f.db))?.generation).toBe(1);
    } finally {
      await f.close();
    }
  });

test("a signed installation webhook and the ten-minute sweep refresh the cached list", async () => {
  const { f, installations, listed } = await connectedWorkspace();
  try {
    expect(await listed()).toEqual(["acme/widgets"]);
    const changed = async (action: string) => {
      const body = JSON.stringify({ action, installation: { id: 22 } });
      const signature = createHmac("sha256", "hook").update(body).digest("hex");
      const request = new Request("https://paws.example/webhooks/github", {
        method: "POST",
        headers: {
          "x-hub-signature-256": `sha256=${signature}`,
          "x-github-delivery": action,
          "x-github-event": "installation_repositories",
        },
        body,
      });
      const context = f.context();
      const inbox = {
        accept: async () => {},
        async repositoriesChanged(id: string | null) {
          const found = await context.connections.list();
          await installations.refresh(found.find((entry) => entry.id === id)!);
        },
      };
      const codeHost = { plugin: f.plugin, context, check: async () => false, inbox };
      const response = await handleCodeHostWebhook(request, codeHost, { enabled: true });
      expect(response.status).toBe(200);
    };
    f.github.installed.push(gadgets);
    await changed("added");
    let before = f.calls.length;
    expect(await listed()).toEqual(["acme/gadgets", "acme/widgets"]);
    expect(f.calls.length).toBe(before);
    f.github.installed.pop();
    await changed("removed");
    expect(await listed()).toEqual(["acme/widgets"]);
    f.github.installed.push(gadgets);
    await changed("added");
    f.github.installed.pop();
    f.advance(599_000);
    await installations.sweep();
    expect(await listed()).toEqual(["acme/gadgets", "acme/widgets"]);
    f.advance(2_000);
    await installations.sweep();
    before = f.calls.length;
    expect(await listed()).toEqual(["acme/widgets"]);
    expect(f.calls.length).toBe(before);
  } finally {
    await f.close();
  }
});

test("browser App setup requires admin confirmation before any credentials become active", async () => {
  const f = await fixture({ configured: false });
  const dir = join(f.home, "secrets");
  mkdirSync(dir);
  writeFileSync(join(dir, ".envelope-key"), randomBytes(32), { mode: 0o600 });
  const secrets = await useDatabaseSecrets(f.db, dir);
  try {
    const handler = f.handler();
    const url = "https://paws.example/api/workspaces/github-app";
    const payload = {
      appId: "99",
      clientId: "Iv1.fake",
      clientSecret: "oauth-secret",
      privateKeyPem: key,
      webhookSecret: "webhook-secret",
    };
    const post = (role: string, body = payload) =>
      handler(
        f.request(role, url, {
          method: "POST",
          headers: {
            origin: "https://paws.example",
            "content-type": "application/json",
            "x-paws-csrf": f.sessions[role]!.session.csrfToken,
          },
          body: JSON.stringify(body),
        }),
      );
    expect(
      ((await (await handler(f.request("admin", url)))!.json()) as { configured: boolean })
        .configured,
    ).toBe(false);
    expect((await post("member"))!.status).toBe(403);
    const bad = await post("admin", { ...payload, privateKeyPem: "bad PEM" });
    expect(bad!.status).toBe(400);
    expect(((await bad!.json()) as { error: string }).error).toContain("PEM");
    expect(await f.db.run(secretRowsSteps)).toEqual([]);
    f.setAppStatus(401);
    const refused = await post("admin");
    expect(refused!.status).toBe(400);
    expect(await refused!.json()).toMatchObject({
      error: "GitHub HTTP 401: A JSON web token could not be decoded",
    });
    expect(await f.db.run(secretRowsSteps)).toEqual([]);
    f.setAppStatus(200);
    const proposed = await post("admin");
    expect(proposed!.status).toBe(200);
    expect(proposed!.headers.get("set-cookie")).toContain("__Host-paws-login=");
    const text = await proposed!.text();
    expect(text).toContain("https://github.com/login/oauth/authorize");
    expect(text).not.toMatch(/oauth-secret|webhook-secret|PRIVATE KEY/);
    expect(await f.db.run(secretRowsSteps)).toEqual([]);
    expect(loadGitHubAppCredentials(f.home)).toBeNull();
  } finally {
    await secrets.close();
    await f.close();
  }
});

test("the App form shows saved IDs without the stored secrets", async () => {
  const f = await fixture();
  try {
    const response = await f.handler()(
      f.request("admin", "https://paws.example/api/workspaces/github-app"),
    );
    const body = await response!.json();
    expect(body).toMatchObject({
      configured: true,
      sources: {
        appId: { source: "settings" },
        clientSecret: { source: "settings" },
        webhookSecret: { source: "settings" },
      },
    });
    expect(JSON.stringify(body)).not.toContain("scripted-client-secret");
    expect(loadGitHubAppCredentials(f.home)!.clientSecret).toBe("scripted-client-secret");
  } finally {
    await f.close();
  }
});

async function rotation() {
  const f = await fixture();
  const dir = join(f.home, "secrets");
  const stage = async (webhookSecret: string, pendingWebhookSecret?: string) => {
    await saveGitHubWebhookSecrets(f.home, { webhookSecret, pendingWebhookSecret });
    return readFileSync(join(dir, "github-browser-app.json"), "utf8");
  };
  const staged = {
    pending: await stage("old-webhook-marker", "pending-webhook-marker"),
    promoted: await stage("pending-webhook-marker"),
  };
  const old = await stage("old-webhook-marker");
  await f.db.run((q) => writeSecretSteps(q, "github-browser-app.json", old, null));
  const secrets = await useDatabaseSecrets(f.db, dir, { refreshMs: 3_600_000 });
  const server = startServer({
    port: 0,
    webhooks: true,
    codeHost: gitHubHost({ store: f.db, home: f.home }),
  });
  const rotate = async (role = "admin") => {
    const response = (await f.handler()(
      f.request(role, "https://paws.example/api/workspaces/github-app/webhook-secret", {
        method: "POST",
        headers: {
          origin: "https://paws.example",
          "x-paws-csrf": f.sessions[role]!.session.csrfToken,
        },
      }),
    ))!;
    const text = await response.text();
    for (const secret of f.hook.secrets) expect(text).not.toContain(secret);
    return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
  };
  const delivered = async (secret: string) =>
    (
      await fetch(`http://127.0.0.1:${server.port}/webhooks/github`, {
        method: "POST",
        headers: {
          "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update("{}").digest("hex")}`,
        },
        body: "{}",
      })
    ).status === 400;
  return {
    f,
    rotate,
    delivered,
    async savedElsewhere(saved: "pending" | "promoted") {
      const name = "github-browser-app.json";
      const row = (await f.db.run(secretVersionsSteps)).find((entry) => entry.name === name)!;
      await f.db.run((q) => writeSecretSteps(q, name, staged[saved], row.version));
    },
    async close() {
      await server.stop(true);
      await secrets.close();
      await f.close();
    },
  };
}

test("webhook secret rotation sends a pending secret to GitHub, then makes it the only one", async () => {
  const r = await rotation();
  try {
    expect((await r.rotate("member")).status).toBe(403);
    expect(r.f.hook.secrets).toEqual([]);
    expect(await r.rotate()).toEqual({ status: 200, body: { rotated: true } });
    const [next] = r.f.hook.secrets;
    expect(next).toMatch(/^[a-f0-9]{64}$/);
    expect(gitHubWebhookSecrets(r.f.home)).toEqual([next!]);
    expect(await r.delivered(next!)).toBe(true);
    expect(await r.delivered("old-webhook-marker")).toBe(false);
    for (const row of await r.f.db.run(secretRowsSteps)) expect(row.ciphertext).not.toContain(next);
  } finally {
    await r.close();
  }
});

test("a rotation GitHub accepted but Paws could not promote keeps verifying and blocks the next one", async () => {
  const r = await rotation();
  try {
    r.f.hook.before = () => secretWrites(r.f.db, true);
    expect((await r.rotate()).status).toBe(503);
    r.f.hook.before = undefined;
    const [pending] = r.f.hook.secrets;
    expect(await r.delivered(pending!)).toBe(true);
    expect(await r.delivered("old-webhook-marker")).toBe(true);
    expect((await r.rotate()).body.error).toBe("A previous rotation is still pending. Try again.");
    expect(r.f.hook.secrets).toEqual([pending!]);
    await secretWrites(r.f.db, false);
    r.f.advance(120001);
    expect((await r.rotate()).status).toBe(200);
    expect(r.f.hook.secrets.slice(0, 2)).toEqual([pending!, pending!]);
    const latest = r.f.hook.secrets.at(-1)!;
    expect(latest).not.toBe(pending);
    expect(gitHubWebhookSecrets(r.f.home)).toEqual([latest]);
    expect(await r.delivered(pending!)).toBe(false);
  } finally {
    await r.close();
  }
});

test("a rejected webhook update can be retried after an admin verifies a replacement App key", async () => {
  const r = await rotation();
  const { f } = r;
  try {
    f.hook.status = 401;
    expect((await r.rotate()).status).toBe(502);
    const pending = f.hook.secrets[0]!;
    expect(gitHubWebhookSecrets(f.home)).toEqual(["old-webhook-marker", pending]);
    const replacement = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    }).privateKey;
    const origin = "https://paws.example";
    const repair = (fields: Record<string, string> = {}) =>
      f.handler()(
        f.request("admin", origin + "/api/workspaces/github-app", {
          method: "POST",
          headers: {
            origin,
            "content-type": "application/json",
            "x-paws-csrf": f.sessions.admin!.session.csrfToken,
          },
          body: JSON.stringify({
            appId: "99",
            clientId: "Iv1.fake",
            privateKeyPem: replacement,
            ...fields,
          }),
        }),
      );
    expect((await repair({ webhookSecret: "cannot-replace" }))?.status).toBe(409);
    await saveGitHubAppFields(f.home, { rotatingUntil: f.clock() + 60000 });
    expect((await repair())?.status).toBe(409);
    f.advance(120001);
    await write(f.db, (q) =>
      q.orm
        .update(q.t.workspaceUser)
        .set({ githubId: 1234 })
        .where(eq(q.t.workspaceUser.id, "admin")),
    );
    const start = await repair();
    expect(start?.status).toBe(200);
    expect(loadGitHubAppCredentials(f.home)?.privateKeyPem === key).toBe(true);
    const state = new URL(
      ((await start!.json()) as { redirect: string }).redirect,
    ).searchParams.get("state");
    const login = start!.headers.get("set-cookie")!.split(";")[0]!;
    const workspace = createWorkspaceAccess({
      store: f.db,
      publicUrl: origin,
      clientId: "",
      githubAttributionClient: () => loadGitHubAppCredentials(f.home) ?? undefined,
      secretsDir: join(f.home, "secrets"),
      fetch: mockGitHubSignInFetch,
      now: f.clock,
    });
    const result = await workspace.handle(
      new Request(origin + "/auth/github/callback?code=owner&state=" + state, {
        headers: { cookie: WORKSPACE_COOKIE + "=" + f.sessions.admin!.token + "; " + login },
      }),
    );
    expect(result?.status).toBe(303);
    expect(loadGitHubAppCredentials(f.home)?.privateKeyPem === replacement).toBe(true);
    expect(gitHubWebhookSecrets(f.home)).toEqual(["old-webhook-marker", pending]);
    f.hook.status = 200;
    expect((await r.rotate()).status).toBe(200);
    expect(f.hook.secrets.slice(0, 2)).toEqual([pending, pending]);
    expect(gitHubWebhookSecrets(f.home)).toEqual([f.hook.secrets.at(-1)!]);
    expect(await r.delivered(pending)).toBe(false);
  } finally {
    await r.close();
  }
});

test("webhooks follow secrets saved by another process after the secret table refreshes", async () => {
  const r = await rotation();
  try {
    await r.savedElsewhere("pending");
    await refreshStoredSecrets();
    expect(await r.delivered("pending-webhook-marker")).toBe(true);
    expect(await r.delivered("old-webhook-marker")).toBe(true);
    await r.savedElsewhere("promoted");
    await refreshStoredSecrets();
    expect(await r.delivered("old-webhook-marker")).toBe(false);
    expect(await r.delivered("pending-webhook-marker")).toBe(true);
    await r.savedElsewhere("pending");
    expect((await r.rotate()).status).toBe(200);
    expect(r.f.hook.secrets[0]).toBe("pending-webhook-marker");
  } finally {
    await r.close();
  }
});

test("a stale repository editor cannot replace mappings added from Projects", async () => {
  const { f, get, put } = await connectedWorkspace();
  try {
    f.github.installed.push(gadgets);
    const generation = (await get()).body.generation as number;
    expect((await put(["acme/widgets", "acme/gadgets"], generation))?.status).toBe(200);
    expect((await put(["acme/widgets"], generation))?.status).toBe(409);
    expect(await repositoryCount(f.db)).toBe(2);
  } finally {
    await f.close();
  }
});
