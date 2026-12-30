import { generateKeyPairSync } from "node:crypto";
import { mockGitHubSignInFetch, seedGitHubWorkspace } from "./fixtures/github-sign-in";
import { useDatabaseSecrets, sealSecret } from "../src/credentials";
import {
  GITHUB_APP_RECORD,
  gitHubWebhookSecrets,
  loadGitHubAppCredentials,
  saveGitHubAppFields,
  sealGitHubAppFields,
} from "../src/config";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitHubCodeHost } from "../packages/plugin-github/src/host";
import { codeHostGuide } from "../src/plugins";
import { eq } from "drizzle-orm";
import {
  readSecretSteps,
  writeSecretSteps,
  insertQueuedItem,
  sourcelessItemDeciderSteps,
  standaloneTeamId,
  standaloneWorkspace,
  workspaceMember,
  type Db,
} from "../src/db";
import {
  beginGitHubAppRotation,
  createAdminLink,
  workspaceTokenHash,
  createWorkspaceAccess,
  requestWorkspaceSession,
  WORKSPACE_COOKIE,
} from "../src/workspace";
import { tempStore } from "./pglite";

const ORIGIN = "http://127.0.0.1:8787";
const SETUP_TOKEN = "fixture-setup-token";

type Fixture = Awaited<ReturnType<typeof fixture>>;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "paws-github-sign-in-"));
  const { db, close } = await tempStore();
  cleanups.push(async () => {
    await close();
    rmSync(root, { recursive: true, force: true });
  });
  let setupToken: string | null = SETUP_TOKEN;
  let nextUser = { id: 1, login: "first-admin" };
  const access = createWorkspaceAccess({
    store: db,
    publicUrl: ORIGIN,
    clientId: "",
    secretsDir: join(root, "secrets"),
    githubAttributionClient: { clientId: "app-client", clientSecret: "fixture-secret" },
    setup: {
      token: async () => setupToken,
      forget: async () => {
        setupToken = null;
      },
    },
    fetch: (async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://github.com/login/oauth/access_token")
        return Response.json({ access_token: "ghu_fixture", scope: "", token_type: "bearer" });
      if (url.href === "https://api.github.com/user")
        return Response.json({ ...nextUser, type: "User", name: nextUser.login });
      throw new Error(`Unexpected request to ${url.href}`);
    }) as typeof fetch,
  });
  async function signIn(start: string, as: { id: number; login: string }) {
    nextUser = as;
    const begun = await access.handle(new Request(`${ORIGIN}${start}`));
    if (begun?.status !== 303) return { status: begun?.status ?? 404, cookie: null };
    const target = new URL(begun.headers.get("location")!);
    expect(target.origin + target.pathname).toBe("https://github.com/login/oauth/authorize");
    const login = begun.headers.get("set-cookie")!.split(";")[0]!;
    const state = target.searchParams.get("state")!;
    const done = await access.handle(
      new Request(`${ORIGIN}/auth/github/callback?state=${state}&code=fixture`, {
        headers: { cookie: login },
      }),
    );
    const cookie =
      done?.headers
        .getSetCookie()
        .find((value) => value.startsWith(`${WORKSPACE_COOKIE}=`))
        ?.split(";")[0] ?? null;
    return { status: done?.status ?? 404, cookie, body: await done?.text() };
  }
  async function session(cookie: string) {
    const response = await access.handle(
      new Request(`${ORIGIN}/api/auth/session`, { headers: { cookie } }),
    );
    return { status: response!.status, body: (await response!.json()) as Record<string, unknown> };
  }
  async function api(cookie: string, method: string, path: string, body?: unknown) {
    const csrf = ((await session(cookie)).body["csrfToken"] as string | undefined) ?? "";
    const response = await access.handle(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers: {
          cookie,
          origin: ORIGIN,
          "x-paws-csrf": csrf,
          "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
    return { status: response!.status, body: (await response!.json()) as Record<string, unknown> };
  }
  return { db, access, signIn, session, api };
}

async function claim(f: Fixture) {
  const admin = await f.signIn(`/setup?token=${SETUP_TOKEN}`, { id: 1, login: "first-admin" });
  expect(admin.status).toBe(303);
  const workspace = (await standaloneWorkspace(f.db))!;
  expect(workspace.organizationId).toBeNull();
  return { cookie: admin.cookie!, workspaceId: workspace.id };
}

async function memberOf(db: Db, workspaceId: string, githubId: number) {
  const user = await db.run((q) =>
    q.one(
      q.orm
        .select({ id: q.t.workspaceUser.id })
        .from(q.t.workspaceUser)
        .where(eq(q.t.workspaceUser.githubId, githubId)),
    ),
  );
  return user ? workspaceMember(db, workspaceId, user.id) : null;
}

test("the setup link makes the first GitHub account the admin of a workspace without Linear", async () => {
  const f = await fixture();
  const { cookie, workspaceId } = await claim(f);
  const admin = await memberOf(f.db, workspaceId, 1);
  expect(admin).toMatchObject({ role: "admin", linearUserId: null });
  expect(admin?.teamIds).toEqual([standaloneTeamId(workspaceId)]);
  expect((await f.session(cookie)).status).toBe(200);
  const again = await f.signIn(`/setup?token=${SETUP_TOKEN}`, { id: 9, login: "late" });
  expect(again.status).toBe(410);
  const wrong = await f.signIn("/setup?token=guess", { id: 9, login: "late" });
  expect(wrong.status).toBe(410);
});

test("a wrong setup token is refused before anyone claims the workspace", async () => {
  const f = await fixture();
  const wrong = await f.signIn("/setup?token=guess", { id: 1, login: "first-admin" });
  expect(wrong.status).toBe(403);
  expect(await standaloneWorkspace(f.db)).toBeNull();
});

test("only invited GitHub accounts sign in, and a revoked member is refused", async () => {
  const f = await fixture();
  const { cookie, workspaceId } = await claim(f);
  const stranger = await f.signIn("/auth/github", { id: 2, login: "stranger" });
  expect(stranger.status).toBe(403);
  expect(stranger.cookie).toBeNull();
  expect(stranger.body).toContain("stranger has not been invited");
  expect(stranger.body).toContain("This account has no invitation");
  expect(stranger.body).toContain('href="/auth/github"');

  const invited = await f.api(cookie, "POST", "/api/workspaces/invites", { login: "@Invited-Dev" });
  expect(invited.status).toBe(200);
  const listed = await f.api(cookie, "GET", "/api/workspaces/invites");
  expect(JSON.stringify(listed.body)).toContain("invited-dev");

  const member = await f.signIn("/auth/github", { id: 3, login: "invited-dev" });
  expect(member.status).toBe(303);
  expect(await memberOf(f.db, workspaceId, 3)).toMatchObject({ role: "member", active: true });
  const renamed = await f.signIn("/auth/github", { id: 3, login: "renamed-dev" });
  expect(renamed.status).toBe(303);
  // Invariant: A member cannot invite people.
  const refused = await f.api(member.cookie!, "POST", "/api/workspaces/invites", { login: "x" });
  expect(refused.status).toBe(403);

  const userId = (await memberOf(f.db, workspaceId, 3))!.userId;
  const revoke = await f.api(cookie, "PUT", "/api/workspaces/members", { userId, revoked: true });
  expect(revoke.status).toBe(200);
  const revoked = await f.signIn("/auth/github", { id: 3, login: "renamed-dev" });
  expect(revoked.status).toBe(403);
  expect(revoked.cookie).toBeNull();
});

test("a revoked invite cannot be used", async () => {
  const f = await fixture();
  const { cookie } = await claim(f);
  await f.api(cookie, "POST", "/api/workspaces/invites", { login: "maybe" });
  const listed = (await f.api(cookie, "GET", "/api/workspaces/invites")).body as {
    invites: { id: string }[];
  };
  const revoked = await f.api(cookie, "PUT", "/api/workspaces/invites", {
    inviteId: listed.invites[0]!.id,
    revoked: true,
  });
  expect(revoked.status).toBe(200);
  expect((await f.signIn("/auth/github", { id: 4, login: "maybe" })).status).toBe(403);
});

test("GitHub is the only sign-in route", async () => {
  const f = await fixture();
  for (const path of ["/auth/linear", "/auth/linear/callback"])
    expect(await f.access.handle(new Request(ORIGIN + path))).toBeNull();
  const anonymous = await f.access.handle(new Request(`${ORIGIN}/api/auth/session`));
  expect(anonymous?.status).toBe(401);
  expect(await anonymous!.json()).toMatchObject({ signIn: "github", configured: true });
});

test("on an item with no source, the starter and admins decide and other members do not", async () => {
  const f = await fixture();
  const { cookie, workspaceId } = await claim(f);
  for (const login of ["starter", "other"])
    await f.api(cookie, "POST", "/api/workspaces/invites", { login });
  await f.signIn("/auth/github", { id: 5, login: "starter" });
  await f.signIn("/auth/github", { id: 6, login: "other" });
  const starter = (await memberOf(f.db, workspaceId, 5))!.userId;
  const other = (await memberOf(f.db, workspaceId, 6))!.userId;
  const admin = (await memberOf(f.db, workspaceId, 1))!.userId;
  const { id: itemId } = await insertQueuedItem(f.db);
  await f.db.run((q) =>
    q.exec(
      q.orm.update(q.t.workItem).set({ ownerUserId: starter }).where(eq(q.t.workItem.id, itemId)),
    ),
  );
  const decides = (userId: string) =>
    f.db.run((q) => sourcelessItemDeciderSteps(q, { itemId, workspaceId, userId }));
  expect(await decides(starter)).toBe(true);
  expect(await decides(admin)).toBe(true);
  expect(await decides(other)).toBe(false);
  const revoke = await f.api(cookie, "PUT", "/api/workspaces/members", {
    userId: starter,
    revoked: true,
  });
  expect(revoke.status).toBe(200);
  expect(await decides(starter)).toBe(false);
});

test("every connected repository belongs to the one team every invited member is in", async () => {
  const f = await fixture();
  const { cookie, workspaceId } = await claim(f);
  const saved = await f.api(cookie, "PUT", "/api/workspaces/repositories", {
    repositories: [{ repository: "Acme/App", teamId: "foreign" }, { repository: "acme/api" }],
  });
  expect(saved.status).toBe(200);
  const listed = (await f.api(cookie, "GET", "/api/workspaces/repositories")).body as {
    repositories: { repository: string; teamId: string }[];
  };
  expect(listed.repositories.map(({ repository, teamId }) => [repository, teamId]).sort()).toEqual([
    ["acme/api", standaloneTeamId(workspaceId)],
    ["acme/app", standaloneTeamId(workspaceId)],
  ]);
  await f.api(cookie, "POST", "/api/workspaces/invites", { login: "dev" });
  await f.signIn("/auth/github", { id: 7, login: "dev" });
  expect((await memberOf(f.db, workspaceId, 7))?.teamIds).toEqual([standaloneTeamId(workspaceId)]);
});

test("repository setup only offers admins the workspace team", async () => {
  const f = await fixture();
  const { cookie, workspaceId } = await claim(f);
  const teams = await f.access.repositoryTeams(
    new Request(`${ORIGIN}/api/workspaces/github-repositories`, { headers: { cookie } }),
  );
  expect(teams).toEqual([
    { id: standaloneTeamId(workspaceId), name: expect.any(String) as unknown as string, key: "" },
  ]);
  await expect(
    f.access.repositoryTeams(new Request(`${ORIGIN}/api/workspaces/github-repositories`)),
  ).rejects.toThrow("Workspace team access is unavailable.");
});

async function setupFixture(verify?: () => Promise<boolean>) {
  const home = mkdtempSync(join(tmpdir(), "paws-ui-setup-"));
  const secretsDir = join(home, "secrets");
  const { db, close } = await tempStore();
  const secrets = await useDatabaseSecrets(db, secretsDir);
  cleanups.push(async () => {
    await secrets.close();
    await close();
    rmSync(home, { force: true, recursive: true });
  });
  const fields = {
    appId: "10",
    clientId: "client-id",
    clientSecret: "client-secret",
    webhookSecret: "webhook-secret",
    privateKeyPem: generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    }).privateKey,
  };
  let token: string | null = SETUP_TOKEN;
  const app = () => loadGitHubAppCredentials(home);
  const record = () => db.run((q) => readSecretSteps(q, GITHUB_APP_RECORD));
  const access = () =>
    createWorkspaceAccess({
      store: db,
      publicUrl: ORIGIN,
      clientId: "",
      secretsDir,
      githubAttributionClient: () => app() ?? undefined,
      codeHost: codeHostGuide(createGitHubCodeHost()),
      setup: {
        token: async () => token,
        verify,
        forget: async () => {
          token = null;
        },
        configure: (input) => sealGitHubAppFields(home, input),
      },
      fetch: Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          if (new URLSearchParams(String(init?.body)).get("client_secret") === "invalid")
            return Response.json({ error: "incorrect_client_credentials" });
          return mockGitHubSignInFetch(input, init);
        },
        { preconnect: () => undefined },
      ),
    });
  const first = access();
  const get = (path = "/setup?token=" + SETUP_TOKEN) => first.handle(new Request(ORIGIN + path));
  const post = async (overrides: Record<string, string> = {}, origin = ORIGIN) => {
    const response = await first.handle(
      new Request(ORIGIN + "/setup", {
        method: "POST",
        headers: { origin },
        body: new URLSearchParams({ ...fields, token: SETUP_TOKEN, ...overrides }),
      }),
    );
    return response!;
  };
  const callback = async (start: Response, account = "owner", cookie = "") => {
    expect(start.status).toBe(303);
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const login = start.headers.get("set-cookie")!.split(";")[0]!;
    const response = await access().handle(
      new Request(ORIGIN + "/auth/github/callback?state=" + state + "&code=" + account, {
        headers: { cookie: [login, cookie].filter(Boolean).join("; ") },
      }),
    );
    return response!;
  };
  return { db, home, secretsDir, fields, app, record, get, post, callback, first };
}

test("GitHub App setup requires the private link, matching origin and valid fields before OAuth", async () => {
  const { get, post, record } = await setupFixture(async () => {
    throw new Error("client-secret webhook-secret");
  });
  expect((await get("/auth/github"))?.status).toBe(503);
  expect((await get("/setup?token=wrong"))?.status).toBe(403);
  const form = await get();
  expect(form?.status).toBe(200);
  expect(form?.headers.get("cache-control")).toBe("no-store");
  const html = await form!.text();
  expect(html).toContain('class="paws-guide"');
  expect(html).toContain("callback_urls%5B%5D=");
  expect(html).toContain("webhook_active=false");
  expect(html).not.toContain(ORIGIN + "/webhooks/github");
  for (const field of ["appId", "clientId", "clientSecret", "webhookSecret", "privateKeyPem"])
    expect(html).toContain('name="' + field + '"');
  expect((await post({ token: "wrong" })).status).toBe(403);
  expect((await post({}, "https://somewhere.invalid")).status).toBe(403);
  const invalid = await post({ privateKeyPem: "bad-key" });
  expect(invalid.status).toBe(400);
  expect(await invalid.text()).not.toMatch(/bad-key|client-secret|webhook-secret/);
  expect((await post({ webhookSecret: "" })).status).toBe(400);
  expect((await post({ appId: "x" })).status).toBe(400);
  expect((await post({ unexpected: "x" })).status).toBe(400);
  const mismatch = await post();
  expect(mismatch.status).toBe(400);
  expect(await mismatch.text()).not.toMatch(/client-secret|webhook-secret/);
  expect(await record()).toBeNull();
});

test("only a successful first GitHub sign-in saves the App and enables subsequent sign-ins without restart", async () => {
  const { get, post, record, db, callback, app, first } = await setupFixture();
  expect((await callback(await post({ clientSecret: "invalid" }))).status).toBe(400);
  expect(await standaloneWorkspace(db)).toBeNull();
  expect(await record()).toBeNull();
  expect((await get())?.status).toBe(200);
  const start = await post();
  const late = await post({ clientSecret: "too-late" });
  const pending = await db.run((q) => q.all(q.orm.select().from(q.t.workspaceOauthRequest)));
  expect(pending.length).toBe(2);
  expect(JSON.stringify([...pending, ...start.headers])).not.toMatch(
    /too-late|client-secret|webhook-secret|PRIVATE KEY|fixture-setup-token/,
  );
  expect(await record()).toBeNull();
  const success = await callback(start);
  expect(success.status).toBe(303);
  const cookie = success.headers
    .getSetCookie()
    .find((v) => v.startsWith(WORKSPACE_COOKIE + "="))!
    .split(";")[0]!;
  expect((await callback(late, "outsider")).status).toBe(400);
  expect(await memberOf(db, (await standaloneWorkspace(db))!.id, 1234)).toMatchObject({
    role: "admin",
  });
  expect((await record())?.value).not.toMatch(/client-secret|webhook-secret|PRIVATE KEY/);
  expect(app()?.clientSecret).toBe("client-secret");
  expect((await get())?.status).toBe(410);
  expect((await post()).status).toBe(410);
  expect((await get("/auth/github"))?.status).toBe(303);
  const signedIn = new Request(ORIGIN + "/api/settings/plugins", { headers: { cookie } });
  const { principal } = (await requestWorkspaceSession(db, signedIn, Date.now()))!;
  expect(await first.githubAccount(signedIn, principal).read()).toMatchObject({
    notConfigured: null,
  });
});

test("a competing App write rolls back the first admin claim and keeps the setup link", async () => {
  const { post, get, db, record, callback, secretsDir, app } = await setupFixture();
  const start = await post();
  const existing = sealSecret(
    secretsDir,
    GITHUB_APP_RECORD,
    JSON.stringify({ installationId: "123" }),
  );
  await db.run((q) => writeSecretSteps(q, GITHUB_APP_RECORD, existing, null));
  expect((await callback(start)).status).toBe(400);
  expect(await standaloneWorkspace(db)).toBeNull();
  expect((await record())?.value).toBe(existing);
  expect((await get())?.status).toBe(200);
  expect((await callback(await post())).status).toBe(303);
  expect(app()).toMatchObject({ clientId: "client-id", installationId: "123" });
  expect((await get())?.status).toBe(410);
});

test("GitHub App rotation requires the same administrator, session and version and preserves the installation", async () => {
  const { db, post, callback, fields, home, secretsDir, app, record } = await setupFixture();
  const signedIn = await callback(await post());
  const cookie = signedIn.headers
    .getSetCookie()
    .find((v) => v.startsWith(WORKSPACE_COOKIE + "="))!
    .split(";")[0]!;
  const sessionHash = workspaceTokenHash(cookie.split("=")[1]!);
  const begin = async () =>
    beginGitHubAppRotation(db, {
      fields: { ...fields, clientSecret: "rotated" },
      sessionHash,
      version: (await record())!.version,
      origin: ORIGIN,
      secretsDir,
      now: Date.now(),
    });
  expect((await callback(await begin(), "outsider", cookie)).status).toBe(400);
  expect((await callback(await begin(), "owner")).status).toBe(400);
  const stale = await begin();
  await saveGitHubAppFields(home, { installationId: "123", pendingWebhookSecret: "pending" });
  expect((await callback(stale, "owner", cookie)).status).toBe(400);
  await saveGitHubAppFields(home, { rotatingUntil: Date.now() + 120000 });
  expect((await callback(await begin(), "owner", cookie)).status).toBe(400);
  expect(app()?.clientSecret).toBe("client-secret");
  await saveGitHubAppFields(home, { rotatingUntil: Date.now() - 1 });
  const updated = await callback(await begin(), "owner", cookie);
  expect(updated.status).toBe(303);
  expect(updated.headers.get("location")).toBe("/dashboard/workspace/plugins/code-host/github");
  expect(app()).toMatchObject({ clientSecret: "rotated", installationId: "123" });
  expect(gitHubWebhookSecrets(home)).toEqual([fields.webhookSecret, "pending"]);
});

test("an existing admin can restore a missing GitHub App through their admin link without reopening setup", async () => {
  const { db, post, get, first, callback, fields, secretsDir, app } = await setupFixture();
  await seedGitHubWorkspace(db);
  expect((await get())?.status).toBe(410);
  expect((await post()).status).toBe(410);
  expect((await get("/auth/github"))?.status).toBe(503);
  const result = await createAdminLink(db, { publicUrl: ORIGIN, person: null });
  if ("error" in result) throw new Error(result.error);
  const signedIn = await first.handle(new Request(result.link));
  expect(signedIn?.status).toBe(303);
  const cookie = signedIn!.headers
    .getSetCookie()
    .find((v) => v.startsWith(WORKSPACE_COOKIE + "="))!
    .split(";")[0]!;
  const sessionHash = workspaceTokenHash(cookie.split("=")[1]!);
  const start = await beginGitHubAppRotation(db, {
    fields,
    sessionHash,
    version: null,
    origin: ORIGIN,
    secretsDir,
    now: Date.now(),
  });
  expect((await callback(start, "owner", cookie)).status).toBe(303);
  expect(app()?.clientId).toBe(fields.clientId);
  const restored = await callback((await get("/auth/github"))!);
  expect(restored.status).toBe(303);
  expect(restored.headers.getSetCookie().some((v) => v.startsWith(WORKSPACE_COOKIE + "="))).toBe(
    true,
  );
});

test("an invited member has personal progress isolated from the first admin", async () => {
  const f = await fixture();
  const { cookie, workspaceId } = await claim(f);
  await f.api(cookie, "POST", "/api/workspaces/invites", { login: "teammate" });
  const { cookie: invited } = await f.signIn("/auth/github", { id: 10, login: "teammate" });
  const before = await f.session(invited!);
  expect(before.body.onboarding).toMatchObject({
    revision: 1,
    resumeAt: "workspace",
    status: "active",
  });
  const save = (changes: object) =>
    f.api(invited!, "PUT", "/api/setup/onboarding", {
      workspaceId,
      role: "member",
      preset: "local",
      resumeAt: "review",
      status: "complete",
      expectedRevision: 1,
      ...changes,
    });
  expect((await save({ role: "admin" })).status).toBe(403);
  expect((await save({ resumeAt: "agents" })).status).toBe(400);
  expect((await save({})).status).toBe(200);
  const again = await f.signIn("/auth/github", { id: 10, login: "teammate" });
  expect((await f.session(again.cookie!)).body.onboarding).toMatchObject({
    status: "complete",
    revision: 2,
  });
  expect((await f.session(cookie)).body.onboarding).toMatchObject({
    status: "active",
    revision: 1,
    resumeAt: "workflow",
  });
});

test("first setup accepts a PEM file and rejects invalid file inputs before authorization", async () => {
  const { first, fields } = await setupFixture();
  const send = async (name: string, pem: string) => {
    const body = new FormData();
    for (const [key, value] of Object.entries(fields))
      if (key !== "privateKeyPem") body.set(key, value);
    body.set("token", SETUP_TOKEN);
    body.set("privateKeyPem", new File([pem], name));
    return first.handle(
      new Request(ORIGIN + "/setup", { method: "POST", headers: { origin: ORIGIN }, body }),
    );
  };
  expect((await send("app.txt", fields.privateKeyPem))?.status).toBe(400);
  expect((await send("app.pem", ""))?.status).toBe(400);
  expect((await send("app.pem", "x".repeat(8193)))?.status).toBe(400);
  expect((await send("app.pem", fields.privateKeyPem))?.status).toBe(303);
});
