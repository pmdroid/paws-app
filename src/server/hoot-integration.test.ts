import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createHootApp } from "../../test/plugin-sources";
import { tempStore } from "../../test/pglite";
import { seed } from "../../test/pglite-fixtures";
import { HOOT_WORK_PATH } from "./hoot-work";
import { issueWorkspaceSession, workspaceSessionCookie } from "../workspace";
import {
  createHootIntegration,
  hootChecks,
  HOOT_CONNECTION_PATH,
  HOOT_LINK_CURRENT_PATH,
  hootSetup,
  loadHootIntegration,
  routeHootIntegration,
} from "./hoot-integration";
import { LINK_APPROVE, LINK_EXCHANGE, LINK_REVOKE, LINK_START, USER_GRANT } from "./hoot-links";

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
const config = loadHootIntegration(env)!;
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

function fixture(configOverride = config) {
  const route = createHootIntegration({
    config: configOverride,
    app: { app: createHootApp(), current: async () => true },
    store: store.db,
  });
  return { route };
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
  expect(loadHootIntegration({})).toBeNull();
  expect(() =>
    loadHootIntegration({ ...env, PAWS_HOOT_CALLBACK_URL: "https://hoot.test/other" }),
  ).toThrow();
  const { route } = fixture();
  expect((await routeHootIntegration(service(HOOT_CONNECTION_PATH), undefined))?.status).toBe(404);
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
    const moved = fixture(loadHootIntegration({ ...env, ...changes })!);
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
    new Request(config.origin + HOOT_LINK_CURRENT_PATH, {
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
        new Request(config.origin + HOOT_LINK_CURRENT_PATH, {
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
        new Request(config.origin + HOOT_LINK_CURRENT_PATH, {
          headers: {
            authorization: `Bearer ${token}`,
            "x-paws-user-grant": user_grant,
          },
        }),
      )
    ).status,
  ).toBe(401);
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
  const old = hootSetup({ ...env, PAWS_HOOT_CREATES: "linear_issue" }, true);
  expect(old.config).toBeNull();
  expect(await hootChecks(store.db, old)).toContainEqual(
    expect.objectContaining({
      ok: false,
      detail: expect.stringContaining("PAWS_HOOT_CREATES"),
    }),
  );
});

test("without a running plugin, or with settings it can't use, Hoot is off and Paws says why", async () => {
  expect(hootSetup({}, false)).toEqual({ config: null, problem: null });
  expect(hootSetup(env, true)).toEqual({ config, problem: null });
  for (const settings of [env, { PAWS_HOOT_TOKEN_SHA256: "wrong" }]) {
    const missing = hootSetup(settings, false);
    expect(missing.config).toBeNull();
    expect(await hootChecks(store.db, missing)).toContainEqual({
      name: "Hoot",
      ok: false,
      detail: expect.stringContaining("install @pmdroid/paws-plugin-hoot"),
    });
  }
  const wrong = hootSetup({ ...env, PAWS_HOOT_CALLBACK_URL: "https://hoot.test/other" }, true);
  expect(wrong).toEqual({ config: null, problem: expect.stringContaining("Hoot is off.") });
  expect((await routeHootIntegration(service(HOOT_CONNECTION_PATH), undefined))!.status).toBe(404);
});

test("the Hoot connection validates plugin output and drops undeclared fields", async () => {
  const plugin = createHootApp();
  const check = (body: unknown) =>
    createHootIntegration({
      config,
      app: {
        app: {
          ...plugin,
          async handle() {
            return Response.json(body);
          },
        },
        current: async () => true,
      },
      store: store.db,
    })(service(HOOT_CONNECTION_PATH));
  const connection = { ok: true, creates: "paws_work" };
  expect(await (await check({ ...connection, extra: "private" })).json()).toEqual(connection);
  await expect(check({ ok: true })).rejects.toThrow("http_contract_mismatch");
});
