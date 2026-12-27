import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHootApp } from "../../test/plugin-sources";
import { sealSecret } from "../credentials";
import {
  reserveHootWrite,
  putHootStateSteps,
  readHootStateSteps,
  putWorkspaceUser,
  syncWorkspaceMember,
  workspaceMemberSteps,
} from "../db";
import { tempStore } from "../../test/pglite";
import { seed } from "../../test/pglite-fixtures";
import { createLinearProjectIssues } from "../linear";
import { HOOT_WORK_PATH } from "./hoot-work";
import { issueWorkspaceSession, workspaceSessionCookie } from "../workspace";
import {
  createHootIntegration,
  hootChecks,
  retireHootSignIns,
  HOOT_CONNECTION_PATH,
  HOOT_ISSUES_PATH,
  HOOT_LINK_CURRENT_PATH,
  hootSetup,
  loadHootIntegration,
  routeHootIntegration,
} from "./hoot-integration";
import {
  LINK_APPROVE,
  LINK_EXCHANGE,
  LINK_REVOKE,
  LINK_START,
  USER_GRANT,
  type HootIssueActor,
} from "./hoot-links";

const token = "a".repeat(64);
const organizationId = "10000000-0000-4000-8000-000000000001";
const teamId = "10000000-0000-4000-8000-000000000002";
const projectId = "10000000-0000-4000-8000-000000000003";
const appId = "10000000-0000-4000-8000-000000000005";
const linearUserId = "10000000-0000-4000-8000-000000000006";
const actor = { workspaceId: "workspace", userId: "member", linearUserId };
const userToken = "synthetic-oauth-write-token";
const origin = "https://paws.test";
const callback = "https://hoot.test/auth/paws/callback";
const client = "fixture_issue_client";
const sha = (v: string, encoding: "hex" | "base64url" = "hex") =>
  createHash("sha256").update(v).digest(encoding);
const verifierDigest = (bearer: string) =>
  sha(
    ["paws-hoot-token-v2", organizationId, teamId, projectId, callback, client, bearer].join("\0"),
  );
const env = {
  PAWS_HOOT_TOKEN_SHA256: verifierDigest(token),
  PAWS_HOOT_ORGANIZATION_ID: organizationId,
  PAWS_HOOT_TEAM_ID: teamId,
  PAWS_HOOT_PROJECT_ID: projectId,
  PAWS_HOOT_CALLBACK_URL: callback,
  PAWS_HOOT_LINEAR_CLIENT_ID: client,
  PAWS_PUBLIC_URL: origin,
  PAWS_HOOT_CREATES: "paws_work",
};
const config = loadHootIntegration(env)!;
const state = "s".repeat(43);
const proof = "p".repeat(43);
const code_challenge = sha(proof, "base64url");

let store: Awaited<ReturnType<typeof tempStore>>;
let secretsDir: string;
let browser: Awaited<ReturnType<typeof issueWorkspaceSession>>;

beforeAll(async () => {
  store = await tempStore();
  secretsDir = await mkdtemp(join(tmpdir(), "paws-hoot-link-"));
  const now = Date.now();
  await seed(store.db, (q) =>
    q.orm.insert(q.t.workspace).values({
      id: actor.workspaceId,
      linearOrganizationId: organizationId,
      name: "Example",
      createdAt: now,
    }),
  );
  for (const user of [actor, { ...actor, userId: "other", linearUserId: "another-linear-id" }]) {
    await putWorkspaceUser(store.db, {
      id: user.userId,
      linearUserId: user.linearUserId,
      name: user.userId,
      email: `${user.userId}@example.test`,
    });
    await syncWorkspaceMember(store.db, {
      workspaceId: user.workspaceId,
      userId: user.userId,
      role: "member",
      active: true,
      teamIds: [teamId],
      now,
    });
  }
  browser = await issueWorkspaceSession(store.db, { ...actor, now });
});
afterAll(async () => {
  await store?.close();
  if (secretsDir) await rm(secretsDir, { recursive: true, force: true });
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
  const calls: string[] = [];
  const viewer = { id: appId, app: true, organization: { id: organizationId } };
  let row = {
    id: linearUserId,
    identifier: "DEMO-42",
    url: "https://linear.app/example/issue/DEMO-42/detail",
    team: { id: teamId },
    project: { id: projectId },
    delegate: { id: appId },
    state: { type: "unstarted" },
  };
  let activeMember = true;
  const tracker = createLinearProjectIssues({
    async query(document) {
      calls.push(document);
      return { viewer, issues: { nodes: [row] } };
    },
  });
  const route = createHootIntegration({
    config: configOverride,
    app: { app: createHootApp(), current: async () => true },
    tracker,
    store: store.db,
    enabled: async () => true,
    member: async (scope, principal): Promise<HootIssueActor | null> => {
      if (!activeMember || scope.organizationId !== organizationId) return null;
      const current = await store.db.run((q) =>
        workspaceMemberSteps(q, principal.workspaceId, principal.userId),
      );
      return current?.active && current.linearUserId !== null && current.teamIds.includes(teamId)
        ? {
            workspaceId: current.workspaceId,
            userId: current.userId,
            linearUserId: current.linearUserId,
          }
        : null;
    },
  });
  return {
    route,
    calls,
    revokeMember: () => (activeMember = false),
    updateIssue: (delta: Record<string, unknown>) => (row = { ...row, ...delta }),
  };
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
  const { route, calls } = fixture();
  expect((await routeHootIntegration(service(HOOT_CONNECTION_PATH), undefined))?.status).toBe(404);
  expect(
    (
      await route(
        new Request(origin + HOOT_CONNECTION_PATH, { headers: { cookie: cookie(browser) } }),
      )
    ).status,
  ).toBe(401);
  expect((await route(service(HOOT_ISSUES_PATH, write()))).status).toBe(409);
  expect(calls).toEqual([]);
  for (const key of [
    "PAWS_HOOT_ORGANIZATION_ID",
    "PAWS_HOOT_TEAM_ID",
    "PAWS_HOOT_PROJECT_ID",
  ] as const) {
    const moved = fixture(loadHootIntegration({ ...env, [key]: linearUserId })!);
    expect((await moved.route(service(HOOT_CONNECTION_PATH))).status).toBe(401);
    expect(moved.calls).toEqual([]);
  }
  const ok = await route(service(HOOT_CONNECTION_PATH));
  expect(await ok.json()).toEqual({ ok: true, creates: "paws_work" });
  expect(ok.headers.get("cache-control")).toBe("no-store");
});

test("browser consent requires sign-in and CSRF and a code is single-use", async () => {
  const { route } = fixture();
  const url = await start(route);
  expect((await route(new Request(url.href))).status).toBe(401);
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
  expect(grantBody).not.toContain(userToken);
  const { user_grant, expires_at } = JSON.parse(grantBody) as {
    user_grant: string;
    expires_at: number;
  };
  expect(user_grant).toHaveLength(43);
  expect(expires_at).toBeGreaterThan(Date.now());
  const rows = await store.db.run((q) => q.all(q.orm.select().from(q.t.setting)));
  expect(JSON.stringify(rows)).not.toContain(userToken);
  expect(JSON.stringify(rows)).not.toContain(user_grant);
  expect((await route(service(HOOT_ISSUES_PATH, write(), user_grant))).status).toBe(409);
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
  expect((await route(service(LINK_REVOKE, undefined, user_grant))).status).toBe(200);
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
  switched.revokeMember();
  expect(
    (await switched.route(service(HOOT_WORK_PATH, write("2".repeat(64)), user_grant))).status,
  ).toBe(401);
  expect(switched.calls).toEqual([]);
});

test("the retired setup stays off while earlier issues remain readable only in scope", async () => {
  const old = loadHootIntegration({ ...env, PAWS_HOOT_CREATES: "linear_issue" })!;
  expect(await hootChecks(store.db, { config: old, problem: null })).toContainEqual(
    expect.objectContaining({
      ok: false,
      detail: expect.stringContaining("PAWS_HOOT_CREATES=paws_work"),
    }),
  );
  const { route, calls, updateIssue } = fixture(old);
  expect((await route(service(LINK_START, { state, code_challenge }))).status).toBe(409);
  const rejected = await route(service(HOOT_ISSUES_PATH, write()));
  expect(rejected.status).toBe(409);
  expect(await rejected.text()).toContain("no longer files Linear issues");
  expect(calls).toEqual([]);
  const status = () => route(service(`${HOOT_ISSUES_PATH}/DEMO-42`));
  expect((await status()).status).toBe(404);
  await reserveHootWrite(store.db, linearUserId, "digest");
  expect(await (await status()).json()).toEqual({
    issue_id: linearUserId,
    identifier: "DEMO-42",
    status: "delegated",
    url: "https://linear.app/example/issue/DEMO-42",
  });
  updateIssue({ state: { type: "completed" } });
  expect(await (await status()).json()).toMatchObject({ status: "completed" });
  updateIssue({ project: { id: "different" } });
  expect((await status()).status).toBe(404);
});

test("access and refresh tokens are retired even when Linear is unreachable", async () => {
  const secret = sealSecret(
    secretsDir,
    "integration:hoot:old",
    JSON.stringify({ accessToken: userToken, refreshToken: "synthetic-refresh" }),
  );
  await store.db.transaction(function* (q) {
    for (const kind of ["grant", "code"] as const)
      yield* putHootStateSteps(q, kind, "old", { lineage: "old", secret }, Date.now());
    for (const id of ["two", "three", "four", "five"])
      yield* putHootStateSteps(q, "grant", id, { lineage: "old", secret }, Date.now());
    yield* putHootStateSteps(q, "grant", "work", { secret: null }, Date.now());
  });
  const calls: string[] = [];
  const send = (async (_url: unknown, init: RequestInit) => {
    const body = init.body as URLSearchParams;
    calls.push(body.get("token_type_hint")!);
    if (body.get("token") === userToken) return new Response();
    throw new Error("offline");
  }) as typeof fetch;
  await retireHootSignIns(store.db, secretsDir, send);
  await retireHootSignIns(store.db, secretsDir, send);
  expect(calls.filter((x) => x === "access_token")).toHaveLength(6);
  expect(calls.filter((x) => x === "refresh_token")).toHaveLength(12);
  for (const kind of ["grant", "code"] as const)
    expect(await store.db.run((q) => readHootStateSteps(q, kind, "old"))).toBeNull();
  expect(
    await store.db.run((q) => readHootStateSteps<{ secret: null }>(q, "grant", "work")),
  ).toEqual({
    secret: null,
  });
  expect(await hootChecks(store.db, { config: null, problem: null })).toMatchObject([
    { ok: false, detail: expect.stringContaining("deleted") },
  ]);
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
