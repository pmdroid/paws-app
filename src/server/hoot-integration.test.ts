import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { putWorkspaceUser, syncWorkspaceMember, workspaceMemberSteps } from "../db";
import { tempStore } from "../../test/pglite";
import { seed } from "../../test/pglite-fixtures";
import { createHootIssueTracker, createHootLinearUser, type HootIssueActor } from "../linear";
import { issueWorkspaceSession, workspaceSessionCookie } from "../workspace";
import {
  createHootIntegration,
  HOOT_CONNECTION_PATH,
  HOOT_ISSUES_PATH,
  HOOT_LINK_CURRENT_PATH,
  loadHootIntegration,
  routeHootIntegration,
} from "./hoot-integration";
import {
  LINEAR_CALLBACK,
  LINK_APPROVE,
  LINK_EXCHANGE,
  LINK_REVOKE,
  LINK_START,
  USER_GRANT,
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
};
const config = loadHootIntegration(env)!;
const state = "s".repeat(43);
const proof = "p".repeat(43);
const code_challenge = sha(proof, "base64url");

let store: Awaited<ReturnType<typeof tempStore>>;
let secretsDir: string;
let browser: Awaited<ReturnType<typeof issueWorkspaceSession>>;
let other: Awaited<ReturnType<typeof issueWorkspaceSession>>;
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
  other = await issueWorkspaceSession(store.db, { ...actor, userId: "other", now });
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

function fixture(configOverride = config, renew = false) {
  const calls: { name: string; args?: Record<string, unknown>; user?: boolean }[] = [];
  const organization = { id: organizationId };
  const viewer = { id: appId, app: true, organization };
  const person = { id: linearUserId, app: false, guest: false, active: true, organization };
  let row: Record<string, unknown> | null = null;
  let activeMember = true;
  let lostReply = false;
  let refreshes = 0;
  let rejectRefresh = false;
  const rotatedToken = "synthetic-oauth-rotated-token";
  function record(document: string, args: Record<string, unknown> | undefined, user: boolean) {
    const name = document.split("(")[0]!.split(" ")[1]!.trim();
    calls.push({ name, ...(args && { args }), user });
    return name;
  }
  const tracker = createHootIssueTracker({
    async query(document, args) {
      switch (record(document, args, false)) {
        case "HootIssueDestination":
          return { viewer, projects: { nodes: [{ id: projectId }] } };
        case "HootIssueStatus":
          return { viewer, issues: { nodes: row ? [row] : [] } };
        default:
          throw new Error("Unexpected synthetic app query.");
      }
    },
  });
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/oauth/token")) {
      const form = new URLSearchParams(String(init?.body));
      if (form.get("grant_type") === "refresh_token") {
        refreshes++;
        expect(form.get("refresh_token")).toBe("synthetic-refresh-1");
        if (rejectRefresh) return Response.json({ error: "invalid_grant" }, { status: 400 });
        return Response.json({
          access_token: rotatedToken,
          refresh_token: "synthetic-refresh-2",
          expires_in: 3600,
          scope: "read issues:create",
        });
      }
      expect(form.get("grant_type")).toBe("authorization_code");
      expect(form.get("redirect_uri")).toBe(origin + LINEAR_CALLBACK);
      expect(form.get("code_verifier")).toHaveLength(43);
      return Response.json({
        access_token: userToken,
        ...(renew ? { refresh_token: "synthetic-refresh-1" } : {}),
        expires_in: renew ? 61 : 3600,
        scope: "read issues:create",
      });
    }
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toBe(
      `Bearer ${refreshes ? rotatedToken : userToken}`,
    );
    const { query, variables } = JSON.parse(String(init?.body)) as {
      query: string;
      variables: Record<string, unknown>;
    };
    switch (record(query, variables, true)) {
      case "HootIssueUser":
        return Response.json({ data: { viewer: person } });
      case "HootExistingUserIssue":
        return Response.json({ data: { issues: { nodes: row ? [row] : [] } } });
      case "HootUserIssueCreate": {
        const value = variables.input as Record<string, string>;
        row = {
          id: value.id,
          identifier: "DEMO-42",
          url: "https://linear.app/example/issue/DEMO-42/detail",
          team: { id: value.teamId },
          project: { id: value.projectId },
          creator: { id: person.id },
          delegate: { id: value.delegateId },
          state: { type: "unstarted" },
        };
        if (lostReply) throw new Error("Uncertain user write");
        return Response.json({ data: { issueCreate: { success: true, issue: row } } });
      }
      default:
        throw new Error("Unexpected synthetic Linear user query.");
    }
  }) as typeof fetch;
  const linear = createHootLinearUser({
    clientId: client,
    redirectUri: origin + LINEAR_CALLBACK,
    fetch: fakeFetch,
  });
  const route = createHootIntegration({
    config: configOverride,
    tracker,
    store: store.db,
    secretsDir,
    linear,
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
    person,
    loseReply: () => (lostReply = true),
    revokeMember: () => (activeMember = false),
    rejectRefresh: () => (rejectRefresh = true),
    refreshCount: () => refreshes,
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
  const linear = new URL(permission.headers.get("location")!);
  expect(linear.origin).toBe("https://linear.app");
  expect(linear.searchParams.get("actor")).toBe("user");
  expect(linear.searchParams.get("scope")).toBe("read,issues:create");
  expect(linear.searchParams.get("code_challenge_method")).toBe("S256");
  return new URL(
    origin +
      LINEAR_CALLBACK +
      `?code=synthetic-provider-code&state=${linear.searchParams.get("state")}`,
  );
}
async function mintCode(route: ReturnType<typeof fixture>["route"], resume: URL) {
  const returned = await route(new Request(resume.href, { headers: { cookie: cookie(browser) } }));
  expect(returned.status).toBe(303);
  const target = new URL(returned.headers.get("location")!);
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
  expect((await route(service(HOOT_ISSUES_PATH, write()))).status).toBe(401);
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
  expect(await ok.json()).toEqual({ ok: true, creates: "linear_issue" });
  expect(ok.headers.get("cache-control")).toBe("no-store");
});

test("browser consent requires sign-in and CSRF; real user token remains server-side and grant is single-use", async () => {
  const { route, calls, updateIssue, loseReply } = fixture();
  const url = await start(route);
  expect((await route(new Request(url.href))).status).toBe(401);
  const screen = await route(new Request(url.href, { headers: { cookie: cookie(browser) } }));
  expect(await screen.text()).toContain("Continue to Linear");
  expect(screen.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  expect((await route(authorize(url, browser, "https://wrong.test"))).status).toBe(403);
  expect((await route(authorize(url, browser, origin, "wrong-csrf"))).status).toBe(403);
  const resume = await approve(route, url);
  expect(
    (await route(new Request(resume.href, { headers: { cookie: cookie(other) } }))).status,
  ).toBe(403);
  const code = await mintCode(route, resume);
  expect(
    (await route(new Request(resume.href, { headers: { cookie: cookie(browser) } }))).status,
  ).toBe(403);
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
  expect(
    (await route(service(HOOT_ISSUES_PATH, { ...write(), owner: "other" }, user_grant))).status,
  ).toBe(400);
  expect(
    (await route(service(HOOT_ISSUES_PATH, { ...write(), assigneeId: appId }, user_grant))).status,
  ).toBe(400);
  loseReply();
  const created = await route(service(HOOT_ISSUES_PATH, write(), user_grant));
  expect(await created.json()).toEqual({
    issue_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
    identifier: "DEMO-42",
    status: "delegated",
    url: "https://linear.app/example/issue/DEMO-42",
  });
  expect((await route(service(HOOT_ISSUES_PATH, write(), user_grant))).status).toBe(200);
  expect(
    (await route(service(HOOT_ISSUES_PATH, { ...write(), title: "Changed" }, user_grant))).status,
  ).toBe(409);
  const [mutation] = calls.filter((call) => call.name === "HootUserIssueCreate");
  expect(mutation?.user).toBe(true);
  expect(mutation?.args?.input).toMatchObject({
    teamId,
    projectId,
    assigneeId: linearUserId,
    delegateId: appId,
  });
  expect(mutation?.args?.input).not.toHaveProperty("createAsUser");
  expect(calls.filter((call) => call.name === "HootUserIssueCreate")).toHaveLength(1);
  updateIssue({ project: { id: "different" } });
  expect((await route(service(`${HOOT_ISSUES_PATH}/DEMO-42`))).status).toBe(404);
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
  expect((await route(service(HOOT_ISSUES_PATH, write(), user_grant))).status).toBe(401);
});

test("the Linear callback cannot mint a grant for a different account; members are rechecked on every write", async () => {
  const wrong = fixture();
  const resume = await approve(wrong.route, await start(wrong.route));
  wrong.person.id = "different-linear-account";
  const blocked = await wrong.route(
    new Request(resume.href, { headers: { cookie: cookie(browser) } }),
  );
  expect(blocked.status).toBe(503);
  expect(blocked.headers.get("location")).toBeNull();

  const switched = fixture();
  const code = await mintCode(
    switched.route,
    await approve(switched.route, await start(switched.route)),
  );
  const accepted = await exchange(switched.route, code);
  const { user_grant } = (await accepted.json()) as { user_grant: string };
  switched.revokeMember();
  expect(
    (await switched.route(service(HOOT_ISSUES_PATH, write("2".repeat(64)), user_grant))).status,
  ).toBe(401);
  expect(switched.calls.some((call) => call.name === "HootUserIssueCreate")).toBe(false);
});

test("expired-near access rotates once across concurrent writes without exposing the Linear pair", async () => {
  const f = fixture(config, true);
  const code = await mintCode(f.route, await approve(f.route, await start(f.route)));
  const accepted = await exchange(f.route, code);
  const { user_grant, expires_at } = (await accepted.json()) as {
    user_grant: string;
    expires_at: number;
  };
  expect(expires_at).toBeGreaterThan(Date.now() + 29 * 24 * 60 * 60_000);
  const calls = await Promise.all([
    f.route(service(HOOT_ISSUES_PATH, write("3".repeat(64)), user_grant)),
    f.route(service(HOOT_ISSUES_PATH, write("3".repeat(64)), user_grant)),
  ]);
  expect(calls.map((call) => call.status)).toEqual([200, 200]);
  expect(f.refreshCount()).toBe(1);
  const rows = await store.db.run((q) => q.all(q.orm.select().from(q.t.setting)));
  expect(JSON.stringify(rows)).not.toContain("synthetic-refresh-2");
  expect(JSON.stringify(rows)).not.toContain("synthetic-oauth-rotated-token");
});

test("Linear invalid_grant revokes locally; reuse does not attempt another refresh or mutation", async () => {
  const f = fixture(config, true);
  const code = await mintCode(f.route, await approve(f.route, await start(f.route)));
  const accepted = await exchange(f.route, code);
  const { user_grant } = (await accepted.json()) as { user_grant: string };
  f.rejectRefresh();
  for (let attempt = 0; attempt < 2; attempt++)
    expect(
      (await f.route(service(HOOT_ISSUES_PATH, write("4".repeat(64)), user_grant))).status,
    ).toBe(401);
  expect(f.refreshCount()).toBe(1);
  expect(f.calls.some((call) => call.name === "HootUserIssueCreate")).toBe(false);
});
