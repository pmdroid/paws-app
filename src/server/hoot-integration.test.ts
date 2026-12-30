import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createHootApp } from "../../test/plugin-sources";
import { tempStore } from "../../test/pglite";
import { seed } from "../../test/pglite-fixtures";
import { hootContracts } from "./hoot";
import { issueWorkspaceSession, workspaceSessionCookie } from "../workspace";
import { appChecks, configureApp, type AppEnvironment } from "./app-configuration";
import { connectedAppRoutes, routeApp } from "./connected-app";
import { USER_GRANT } from "./app-links";

const LINK_REVOKE = hootContracts.revoke.path;

const LINK_START = "/api/integrations/hoot/v1/links/start";
const LINK_EXCHANGE = "/api/integrations/hoot/v1/links/exchange";
const HOOT_WORK_PATH = hootContracts.start.path;
const HOOT_CONNECTION_PATH = hootContracts.connection.path;
const HOOT_LINK_CURRENT_PATH = hootContracts.current.path;
const LINK_APPROVE = "/api/integrations/hoot/v1/links/authorize";

const token = "a".repeat(64);
const actor = { workspaceId: "workspace", userId: "member" };
const origin = "https://paws.test";
const callback = "https://hoot.test/auth/paws/callback";
const sha = (v: string, encoding: "hex" | "base64url" = "hex") =>
  createHash("sha256").update(v).digest(encoding);
const env = {
  PAWS_HOOT_TOKEN_SHA256: sha(
    ["paws-hoot-token-v3", actor.workspaceId, callback, token].join("\0"),
  ),
  PAWS_HOOT_WORKSPACE_ID: actor.workspaceId,
  PAWS_HOOT_CALLBACK_URL: callback,
  PAWS_PUBLIC_URL: origin,
  PAWS_HOOT_CREATES: "paws_work",
};
const registration = (app = createHootApp()) => ({
  app,
  id: "hoot",
  package: "@pmdroid/paws-plugin-hoot",
  current: async () => true,
});
const state = "s".repeat(43);
const proof = "p".repeat(43);
const code_challenge = sha(proof, "base64url");

let store: Awaited<ReturnType<typeof tempStore>>;
let browser: Awaited<ReturnType<typeof issueWorkspaceSession>>;

beforeAll(async () => {
  store = await tempStore();
  const now = Date.now();
  await seed(
    store.db,
    (q) =>
      q.orm.insert(q.t.workspace).values({
        id: actor.workspaceId,
        name: "Example",
        createdAt: now,
      }),
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: actor.userId, githubId: 123, name: "Member", email: "member@example.test" }),
    (q) =>
      q.orm
        .insert(q.t.workspaceMember)
        .values({ ...actor, source: "invite", role: "member", active: 1, checkedAt: now }),
  );
  browser = await issueWorkspaceSession(store.db, { ...actor, now });
});
afterAll(async () => {
  await store?.close();
});

function service(path: string, body?: unknown, grant?: string, bearer = token) {
  return new Request(origin + path, {
    method: body !== undefined || grant ? "POST" : "GET",
    headers: {
      authorization: `Bearer ${bearer}`,
      "content-type": "application/json",
      ...(grant ? { [USER_GRANT]: grant } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const write = (request_id = "1".repeat(64)) => ({
  request_id,
  title: "Demo work",
  description: "Test only.",
});
const cookie = (session: typeof browser) => workspaceSessionCookie(session.token).split(";")[0]!;

function fixture(settings: AppEnvironment = env, app = createHootApp()) {
  const dispatch = connectedAppRoutes(store.db, [registration(app)], settings);
  return { route: (request: Request) => dispatch(request)! };
}

async function start(route: ReturnType<typeof fixture>["route"]) {
  const response = await route(service(LINK_START, { state, code_challenge }));
  expect(response.status).toBe(200);
  const url = new URL(((await response.json()) as { authorization_url: string }).authorization_url);
  expect(url.origin).toBe(origin);
  expect(url.pathname.startsWith(`${LINK_APPROVE}/`)).toBe(true);
  expect(url.search).toBe("");
  return url;
}
function authorize(
  url: URL,
  session = browser,
  requestOrigin = origin,
  csrf = session.session.csrfToken,
) {
  return new Request(url.href, {
    method: "POST",
    headers: {
      origin: requestOrigin,
      cookie: cookie(session),
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ csrf, decision: "allow" }),
  });
}
async function approve(route: ReturnType<typeof fixture>["route"], url: URL) {
  const permission = await route(authorize(url));
  expect(permission.status).toBe(303);
  const target = new URL(permission.headers.get("location")!);
  expect(target.origin + target.pathname).toBe(callback);
  expect([...target.searchParams.keys()].sort()).toEqual(["code", "state"]);
  expect(target.searchParams.get("state")).toBe(state);
  return target.searchParams.get("code")!;
}
async function exchange(
  route: ReturnType<typeof fixture>["route"],
  code: string,
  code_verifier = proof,
) {
  return route(service(LINK_EXCHANGE, { code, code_verifier }));
}

test("service credentials stay exact-scope and never authorize a user write on their own", async () => {
  expect(configureApp(registration(), {}).config).toBeNull();
  expect(
    configureApp(registration(), { ...env, PAWS_HOOT_CALLBACK_URL: "https://hoot.test/other" })
      .config,
  ).toBeNull();
  const { route } = fixture();
  expect((await routeApp(service(HOOT_CONNECTION_PATH), undefined))?.status).toBe(404);
  expect(
    (
      await route(
        new Request(origin + HOOT_CONNECTION_PATH, { headers: { cookie: cookie(browser) } }),
      )
    ).status,
  ).toBe(401);
  expect((await route(service(HOOT_WORK_PATH, write()))).status).toBe(401);
  for (const changes of [
    { PAWS_HOOT_WORKSPACE_ID: "other" },
    { PAWS_HOOT_CALLBACK_URL: "https://other.test/auth/paws/callback" },
  ]) {
    const moved = fixture({ ...env, ...changes });
    expect((await moved.route(service(HOOT_CONNECTION_PATH))).status).toBe(401);
  }
  const ok = await route(service(HOOT_CONNECTION_PATH));
  expect(await ok.json()).toEqual({ ok: true, creates: "paws_work" });
  expect(ok.headers.get("cache-control")).toBe("no-store");
});

test("browser consent requires sign-in and CSRF and a code is single-use", async () => {
  const { route } = fixture();
  const url = await start(route);
  const signedOut = await route(new Request(url.href));
  expect(signedOut.status).toBe(401);
  expect(await signedOut.text()).toContain('href="/auth/github"');
  const screen = await route(new Request(url.href, { headers: { cookie: cookie(browser) } }));
  expect(await screen.text()).toContain("start work as you");
  expect(screen.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  expect((await route(authorize(url, browser, "https://wrong.test"))).status).toBe(403);
  expect((await route(authorize(url, browser, origin, "wrong-csrf"))).status).toBe(403);
  const code = await approve(route, url);
  expect((await route(authorize(url))).status).toBe(404);
  expect((await exchange(route, code, "q".repeat(43))).status).toBe(401);
  const outcomes = await Promise.all([exchange(route, code), exchange(route, code)]);
  expect(outcomes.map((outcome) => outcome.status).sort()).toEqual([200, 401]);
  const granted = outcomes.find((outcome) => outcome.status === 200)!;
  const grantBody = await granted.text();
  expect(grantBody).not.toContain(token);
  const { user_grant, expires_at } = JSON.parse(grantBody) as {
    user_grant: string;
    expires_at: number;
  };
  expect(user_grant).toHaveLength(43);
  expect(expires_at).toBeGreaterThan(Date.now());
  const rows = await store.db.run((q) => q.all(q.orm.select().from(q.t.setting)));
  expect(JSON.stringify(rows)).not.toContain(token);
  expect(JSON.stringify(rows)).not.toContain(user_grant);
  const current = await route(
    new Request(origin + HOOT_LINK_CURRENT_PATH, {
      headers: {
        authorization: `Bearer ${token}`,
        "x-paws-user-grant": user_grant,
      },
    }),
  );
  expect(await current.json()).toEqual({ valid: true });
  expect(
    (
      await route(
        new Request(origin + HOOT_LINK_CURRENT_PATH, {
          headers: {
            authorization: `Bearer ${token}`,
          },
        }),
      )
    ).status,
  ).toBe(401);
  const revoked = await route(service(LINK_REVOKE, undefined, user_grant));
  expect(revoked.status).toBe(200);
  expect(await revoked.json()).toEqual({ revoked: true });
  expect(
    (
      await route(
        new Request(origin + HOOT_LINK_CURRENT_PATH, {
          headers: {
            authorization: `Bearer ${token}`,
            "x-paws-user-grant": user_grant,
          },
        }),
      )
    ).status,
  ).toBe(401);
});

test("a pending approval and grant survive package removal, upgrade and rollback", async () => {
  const previous = { ...createHootApp(), setup: undefined };
  const old = fixture(env, previous);
  const url = await start(old.route);
  const absent = connectedAppRoutes(store.db, [], env);
  expect((await absent(authorize(url)))?.status).toBe(404);
  const installed = fixture();
  const code = await approve(installed.route, url);
  const response = await exchange(installed.route, code);
  const { user_grant } = (await response.json()) as { user_grant: string };
  const check = () =>
    new Request(origin + HOOT_LINK_CURRENT_PATH, {
      headers: { authorization: `Bearer ${token}`, [USER_GRANT]: user_grant },
    });
  const rollback = fixture(env, previous);
  expect((await rollback.route(check())).status).toBe(200);
  expect((await rollback.route(service(LINK_REVOKE, undefined, user_grant))).status).toBe(200);
  expect((await installed.route(check())).status).toBe(401);
});

test("a grant revoked during a request cannot authorize a later start", async () => {
  const { route } = fixture();
  const code = await approve(route, await start(route));
  const { user_grant } = (await (await exchange(route, code)).json()) as { user_grant: string };
  const pending = fixture(env, {
    ...createHootApp(),
    async handle({ body }, host) {
      expect(await host.member()).toBe(true);
      expect((await route(service(LINK_REVOKE, undefined, user_grant))).status).toBe(200);
      return host.start(body);
    },
  });
  expect((await pending.route(service(HOOT_WORK_PATH, write(), user_grant))).status).toBe(401);
});

test("members are rechecked on every write", async () => {
  const switched = fixture();
  const code = await approve(switched.route, await start(switched.route));
  const accepted = await exchange(switched.route, code);
  const { user_grant } = (await accepted.json()) as { user_grant: string };
  await seed(store.db, (q) => q.orm.update(q.t.workspaceMember).set({ active: 0 }));
  expect(
    (await switched.route(service(HOOT_WORK_PATH, write("2".repeat(64)), user_grant))).status,
  ).toBe(401);
});

test("Hoot refuses obsolete creation modes without opening a second connection", async () => {
  const old = { ...env, PAWS_HOOT_CREATES: "linear_issue" };
  expect(configureApp(registration(), old).config).toBeNull();
  expect(await appChecks(store.db, [registration()], old)).toContainEqual(
    expect.objectContaining({
      ok: false,
      detail: expect.stringContaining("PAWS_HOOT_CREATES"),
    }),
  );
});

test("missing or malformed setup says how to resume without echoing any credentials", async () => {
  expect(await appChecks(store.db, [], {})).toEqual([]);
  expect(await appChecks(store.db, [registration()], env)).toEqual([]);
  for (const settings of [env, { PAWS_HOOT_TOKEN_SHA256: "wrong" }]) {
    const missing = await appChecks(store.db, [], settings);
    expect(missing).toContainEqual({
      name: "Hoot",
      ok: false,
      detail: expect.stringContaining("install @pmdroid/paws-plugin-hoot"),
    });
    expect(JSON.stringify(missing)).not.toContain(settings.PAWS_HOOT_TOKEN_SHA256);
  }
  const wrong = { ...env, PAWS_HOOT_CALLBACK_URL: "https://hoot.test/other" };
  const errors = await appChecks(store.db, [registration()], wrong);
  expect(errors[0]?.detail).toContain("Hoot is off.");
  expect(errors[0]?.detail).toContain("PAWS_HOOT_CALLBACK_URL");
  expect(JSON.stringify(errors)).not.toContain(env.PAWS_HOOT_TOKEN_SHA256);
  expect((await fixture(wrong).route(service(HOOT_CONNECTION_PATH))).status).toBe(404);
});

test("an ambiguous or unofficial registration never receives a request", async () => {
  const entry = registration();
  for (const apps of [[entry, registration()], [{ ...entry, package: "@example/other" }]]) {
    const route = connectedAppRoutes(store.db, apps, env);
    expect((await route(service(HOOT_CONNECTION_PATH)))?.status).toBe(404);
  }
});

test("service credentials are verified before storage access and storage failures stay private", async () => {
  let attempts = 0;
  const route = connectedAppRoutes(
    store.db,
    [
      {
        ...registration(),
        async current(): Promise<boolean> {
          attempts++;
          throw new Error(env.PAWS_HOOT_TOKEN_SHA256);
        },
      },
    ],
    env,
  );
  expect((await route(service(HOOT_CONNECTION_PATH, undefined, undefined, "wrong")))?.status).toBe(
    401,
  );
  expect(attempts).toBe(0);
  const unavailable = await route(service(HOOT_CONNECTION_PATH));
  expect(unavailable?.status).toBe(503);
  expect(await unavailable?.text()).not.toContain(env.PAWS_HOOT_TOKEN_SHA256);
  expect(attempts).toBe(1);
});

test("the Hoot connection validates plugin output and drops undeclared fields", async () => {
  const plugin = createHootApp();
  const check = (body: unknown) =>
    fixture(env, {
      ...plugin,
      async handle() {
        return Response.json(body);
      },
    }).route(service(HOOT_CONNECTION_PATH));
  const connection = { ok: true, creates: "paws_work" };
  expect(await (await check({ ...connection, extra: "private" })).json()).toEqual(connection);
  await expect(check({ ok: true })).rejects.toThrow("http_contract_mismatch");
});
