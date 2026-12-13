import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { openConnections } from "../src/connections";
import { consumeWorkspaceBootstrap, putWorkspaceUser, syncWorkspaceMember } from "../src/db";
import {
  createSentryRoutes,
  fakeSentryApi,
  openSentryApi,
  openSentryService,
  sentrySignature,
  type SentryApp,
} from "../src/sentry";
import { openToolGrants, type ToolContext } from "../src/tool-grants";
import { openToolRegistry } from "../src/tool-registry";
import {
  issueWorkspaceBootstrap,
  issueWorkspaceSession,
  WORKSPACE_COOKIE,
  workspaceTokenHash,
} from "../src/workspace";
import { tempHome } from "./helpers";
import { sqlRows, sqlRun, tempStore } from "./pglite";

const ORIGIN = "https://paws.example";
const APP: SentryApp = {
  clientId: "client-1",
  clientSecret: "client-secret-1",
  slug: "paws-pilot",
};
const REGION = "https://us.sentry.io";
const INSTALL = "4f0c2a8e-1b7d-4c3e-9a6f-2d5b8e1c7a90";
const OTHER_INSTALL = "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d";
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

async function fixture() {
  const home = tempHome();
  const { db, close } = await tempStore();
  cleanup.push(close, () => rmSync(home, { recursive: true, force: true }));
  const clock = { at: Date.now() };
  const now = () => clock.at;
  const flag = { on: true };
  const enabled = async () => flag.on;
  const sessions: Record<string, { cookie: string; csrf: string }> = {};
  for (const [workspace, org, admin] of [
    ["W1", "ORG1", "ua"],
    ["W2", "ORG2", "ub"],
  ] as const) {
    await putWorkspaceUser(db, {
      id: admin,
      linearUserId: admin,
      name: admin,
      email: `${admin}@x.invalid`,
    });
    const tokenHash = workspaceTokenHash(await issueWorkspaceBootstrap(db, org, clock.at));
    await consumeWorkspaceBootstrap(db, {
      id: workspace,
      organizationId: org,
      name: workspace,
      userId: admin,
      tokenHash,
      now: clock.at,
    });
  }
  await putWorkspaceUser(db, { id: "um", linearUserId: "um", name: "um", email: "m@x.invalid" });
  for (const [workspace, user, role] of [
    ["W1", "ua", "admin"],
    ["W1", "um", "member"],
    ["W2", "ub", "admin"],
  ] as const) {
    const at = { workspaceId: workspace, userId: user, now: clock.at };
    await syncWorkspaceMember(db, { ...at, role, active: true, teamIds: [] });
    const issued = await issueWorkspaceSession(db, at);
    sessions[user] = {
      cookie: `${WORKSPACE_COOKIE}=${issued.token}`,
      csrf: issued.session.csrfToken,
    };
  }

  const connections = openConnections({
    db,
    secretsDir: join(home, "secrets"),
    enabled,
    now,
  });
  const sentry = fakeSentryApi({ now });
  sentry.projects = { "101": "acme", "102": "acme", "201": "other" };
  sentry.issues = [
    { id: "5001", projectId: "101", organization: "acme", title: "Checkout timeout" },
    { id: "5002", projectId: "102", organization: "acme", title: "Payroll export failed" },
    { id: "6001", projectId: "201", organization: "other", title: "Other org" },
  ];
  const app = { value: APP as SentryApp | null };
  const service = openSentryService({ db, connections, api: sentry, now });
  const route = createSentryRoutes({
    db,
    connections,
    service,
    api: sentry,
    app: () => app.value,
    enabled,
    origin: ORIGIN,
    now,
  });

  async function call(user: string | null, method: string, path: string, body?: unknown) {
    const session = user === null ? null : sessions[user]!;
    const headers: Record<string, string> = session
      ? { origin: ORIGIN, cookie: session.cookie, "x-paws-csrf": session.csrf }
      : {};
    const init: RequestInit = { method, headers, redirect: "manual" };
    if (body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body);
    const response = (await route(new Request(`${ORIGIN}${path}`, init)))!;
    const text = await response.text();
    return {
      status: response.status,
      location: response.headers.get("location"),
      text,
      body:
        text && response.headers.get("content-type")?.includes("json")
          ? (JSON.parse(text) as Record<string, unknown>)
          : {},
    };
  }

  const scope = { region: REGION, organization: "acme", projects: ["101"] };

  async function start(user = "ua", body: unknown = scope) {
    const started = await call(user, "POST", "/api/workspaces/sentry/install", body);
    const url = started.status === 200 ? new URL(String(started.body.url)) : null;
    return { ...started, url, state: url?.searchParams.get("state") ?? "" };
  }

  async function finish(
    user: string,
    params: { state: string; installationId?: string; orgSlug?: string; code?: string },
  ) {
    const query = new URLSearchParams({
      code: params.code ?? "grant-1",
      installationId: params.installationId ?? INSTALL,
      orgSlug: params.orgSlug ?? "acme",
      state: params.state,
    });
    return call(user, "GET", `/oauth/sentry/callback?${query}`);
  }

  async function install(user = "ua", body: unknown = scope, installationId = INSTALL) {
    const started = await start(user, body);
    sentry.install({ installationId, organization: "acme", code: "grant-1" });
    return finish(user, { state: started.state, installationId });
  }

  async function status(user = "ua") {
    return (await call(user, "GET", "/api/workspaces/sentry")).body as {
      connections: Record<string, unknown>[];
    };
  }

  async function webhook(payload: unknown, sign = APP.clientSecret, resource = "installation") {
    const raw = JSON.stringify(payload);
    const request = new Request(`${ORIGIN}/webhooks/sentry`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "sentry-hook-resource": resource,
        "sentry-hook-signature": sentrySignature(sign, raw),
      },
      body: raw,
    });
    const response = (await route(request))!;
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  const approve = (binding: Record<string, unknown>) =>
    sqlRun(
      db,
      "INSERT INTO setting(key, value, updated_at) VALUES (?, ?, 0) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      ["slack.channel:W1", JSON.stringify(binding)],
    );
  await approve({ teamId: "T0ONE", channelId: "C0ONE", generation: 1, revision: 1 });
  const grants = openToolGrants({ db, connections, enabled, now });
  const registry = openToolRegistry({ grants, connections, enabled, sources: [service.source()] });
  const channel = (modelProvider = "anthropic"): ToolContext => ({
    workspaceId: "W1",
    actor: { kind: "slack_channel", teamId: "T0ONE", slackUserId: "UMAYA" },
    destination: {
      kind: "slack_channel",
      teamId: "T0ONE",
      channelId: "C0ONE",
      external: false,
      generation: 1,
      revision: 1,
    },
    modelProvider,
    requestId: "req-1",
  });
  const grant = (connectionId: string, operation: string, resource: string) =>
    grants.grant("W1", {
      connectionId,
      destination: "slack_channel",
      teamId: "T0ONE",
      channelId: "C0ONE",
      operation,
      resource,
      modelProvider: "anthropic",
    });

  return {
    db,
    clock,
    flag,
    app,
    sentry,
    connections,
    service,
    call,
    start,
    finish,
    install,
    status,
    webhook,
    registry,
    channel,
    grant,
    scope,
  };
}

const owner = { workspaceId: "W1", memberId: null };

test("an admin installs Sentry and the connection is ready only for the projects it read", async () => {
  const f = await fixture();
  const started = await f.start();
  expect(started.status).toBe(200);
  expect(started.url!.origin + started.url!.pathname).toBe(
    "https://sentry.io/sentry-apps/paws-pilot/external-install/",
  );
  expect([...started.url!.searchParams.keys()]).toEqual(["state"]);
  f.sentry.install({ installationId: INSTALL, organization: "acme", code: "grant-1" });
  const done = await f.finish("ua", { state: started.state });
  expect(done.status).toBe(302);
  expect(done.location).toBe(`${ORIGIN}/dashboard/workspace/integrations?sentry=connected`);

  const { connections } = await f.status();
  expect(connections).toHaveLength(1);
  expect(connections[0]).toMatchObject({
    identityKind: "app_installation",
    installationId: INSTALL,
    state: "active",
    region: REGION,
    organization: "acme",
    projects: ["101"],
    ready: true,
  });
  expect(JSON.stringify(connections)).not.toContain("sntrys-");
  const validation = f.sentry.calls.filter((entry) => entry.method === "listIssues");
  expect(validation.map((entry) => entry.args.project)).toEqual(["101"]);
  const audit = await sqlRows<{ action: string }>(
    f.db,
    "SELECT action FROM workspace_access_audit WHERE workspace_id = 'W1' ORDER BY created_at, id",
  );
  expect(audit.map((row) => row.action)).toContain("sentry.connected");
});

test("a replayed or foreign callback cannot reuse the state", async () => {
  const f = await fixture();
  const started = await f.start();
  f.sentry.install({ installationId: INSTALL, organization: "acme", code: "grant-1" });
  const stolen = await f.finish("um", { state: started.state });
  expect(stolen.location).toEndWith("?sentry=expired");
  expect((await f.finish("ua", { state: started.state })).location).toEndWith("?sentry=connected");
  const exchanges = () => f.sentry.calls.filter((entry) => entry.method === "exchange").length;
  expect(exchanges()).toBe(1);
  expect((await f.finish("ua", { state: started.state })).location).toEndWith("?sentry=expired");
  expect((await f.finish("ua", { state: "made-up" })).location).toEndWith("?sentry=expired");
  expect(exchanges()).toBe(1);
  expect((await f.status()).connections).toHaveLength(1);
});

test("an expired state is refused without exchanging the grant", async () => {
  const f = await fixture();
  const started = await f.start();
  f.sentry.install({ installationId: INSTALL, organization: "acme", code: "grant-1" });
  f.clock.at += 11 * 60_000;
  expect((await f.finish("ua", { state: started.state })).location).toEndWith("?sentry=expired");
  expect(f.sentry.calls.some((entry) => entry.method === "exchange")).toBe(false);
});

test("another organization never becomes a connection", async () => {
  const f = await fixture();
  const renamed = await f.start();
  f.sentry.install({ installationId: INSTALL, organization: "other", code: "grant-1" });
  const wrongSlug = await f.finish("ua", { state: renamed.state, orgSlug: "other" });
  expect(wrongSlug.location).toEndWith("?sentry=wrong_org");
  expect(f.sentry.calls.some((entry) => entry.method === "exchange")).toBe(false);

  const lying = await f.start();
  const forged = await f.finish("ua", { state: lying.state, orgSlug: "acme" });
  expect(forged.location).toEndWith("?sentry=validation_unauthorized");
  expect((await f.status()).connections).toEqual([]);
});

test("a project outside the organization or a leaking answer fails validation", async () => {
  const f = await fixture();
  const blocked = await f.install("ua", { ...f.scope, projects: ["101", "201"] });
  expect(blocked.location).toEndWith("?sentry=validation_wrong_project");
  expect((await f.status()).connections).toEqual([]);

  f.sentry.leak = true;
  const leaked = await f.install("ua", { ...f.scope, projects: ["102"] }, OTHER_INSTALL);
  expect(leaked.location).toEndWith("?sentry=validation_wrong_project");
  expect((await f.status()).connections).toEqual([]);
});

test("the install request cannot carry a redirect, wildcard or all-project scope", async () => {
  const f = await fixture();
  for (const body of [
    { ...f.scope, redirectUri: "https://evil.example/cb" },
    { ...f.scope, projects: ["-1"] },
    { ...f.scope, projects: [] },
    { ...f.scope, projects: ["*"] },
    { ...f.scope, region: "https://evil.example" },
    { ...f.scope, organization: "../acme" },
  ])
    expect((await f.call("ua", "POST", "/api/workspaces/sentry/install", body)).status).toBe(400);
  const done = await f.install();
  expect(new URL(done.location!).origin).toBe(ORIGIN);
});

test("only admins with the experiment on can install", async () => {
  const f = await fixture();
  expect((await f.call(null, "GET", "/api/workspaces/sentry")).status).toBe(401);
  expect((await f.call("um", "POST", "/api/workspaces/sentry/install", f.scope)).status).toBe(403);
  f.flag.on = false;
  expect((await f.call("ua", "POST", "/api/workspaces/sentry/install", f.scope)).status).toBe(404);
  f.flag.on = true;
  f.app.value = null;
  expect((await f.call("ua", "POST", "/api/workspaces/sentry/install", f.scope)).status).toBe(409);
});

test("an installation stays bound to the workspace that installed it", async () => {
  const f = await fixture();
  await f.install();
  const started = await f.call("ub", "POST", "/api/workspaces/sentry/install", f.scope);
  const state = new URL(String(started.body.url)).searchParams.get("state")!;
  const taken = await f.finish("ub", { state, installationId: INSTALL });
  expect(taken.location).toEndWith("?sentry=taken");
  expect((await f.status("ub")).connections).toEqual([]);
});

test("a signed uninstall revokes the connection and an unsigned one changes nothing", async () => {
  const f = await fixture();
  await f.install();
  const deleted = { action: "deleted", installation: { uuid: INSTALL }, data: {} };
  expect((await f.webhook(deleted, "wrong-secret")).status).toBe(401);
  expect((await f.status()).connections[0]!.state).toBe("active");
  expect((await f.webhook(deleted, APP.clientSecret, "issue")).body).toMatchObject({
    ignored: true,
  });
  expect((await f.webhook(deleted)).body).toEqual({ ok: true, revoked: 1 });
  expect((await f.webhook(deleted)).body).toEqual({ ok: true, revoked: 0 });
  expect((await f.status()).connections[0]).toMatchObject({ state: "revoked", ready: false });
});

test("renewal runs once across racing reads and survives uninstall", async () => {
  const f = await fixture();
  f.sentry.expiresIn = 5 * 60_000;
  await f.install();
  const [view] = await f.connections.list(owner);
  const release = f.sentry.hold("renew");
  const both = Promise.all([f.service.renew(owner, view!), f.service.renew(owner, view!)]);
  release();
  await both;
  expect(f.sentry.calls.filter((entry) => entry.method === "renew")).toHaveLength(1);
  const renewed = await f.connections.get(owner, view!.id);
  expect(renewed.revision).toBe(view!.revision + 1);
  const credential = await f.service.credential(owner, renewed);
  expect(credential.kind === "secret" && credential.accessToken).toContain("sntrys-fake-");

  const racing = f.sentry.hold("renew");
  f.clock.at += 10 * 60_000;
  const lost = f.service.renew(owner, await f.connections.get(owner, view!.id));
  await f.connections.revoke(owner, view!.id, null);
  racing();
  expect(
    await lost.then(
      () => "renewed",
      (error: Error) => error.message,
    ),
  ).toContain("revoked");
});

test("an expired token that can't renew serves no data", async () => {
  const f = await fixture();
  f.sentry.expiresIn = 60_000;
  await f.install();
  const [view] = await f.connections.list(owner);
  await f.grant(view!.id, "sentry.list_issues", "101");
  f.clock.at += 2 * 60_000;
  f.sentry.failNext("renew", 401);
  const bound = await f.registry.bind(f.channel());
  const answer = await bound.call("sentry_list_issues", { project: "101" });
  expect(answer.isError).toBe(true);
  expect(answer.text).not.toContain("Checkout");
  expect((await f.connections.get(owner, view!.id)).state).toBe("expired");
});

test("granted, bound projects read sanitized issues; everything else is refused", async () => {
  const f = await fixture();
  await f.install("ua", { ...f.scope, projects: ["101"] });
  const [view] = await f.connections.list(owner);
  await f.grant(view!.id, "sentry.list_issues", "101");
  await f.grant(view!.id, "sentry.get_issue", "101");
  await f.grant(view!.id, "sentry.list_issues", "102");
  const bound = await f.registry.bind(f.channel());
  expect(bound.definitions.map((entry) => entry.name).toSorted()).toEqual([
    "sentry_get_issue",
    "sentry_list_issues",
  ]);

  const listed = await bound.call("sentry_list_issues", { project: "101" });
  expect(listed.isError).toBeUndefined();
  const shown = JSON.parse(listed.text) as { project: string; issues: Record<string, unknown>[] };
  expect(shown.project).toBe("101");
  expect(shown.issues).toHaveLength(1);
  expect(Object.keys(shown.issues[0]!).toSorted()).toEqual(
    [
      "count",
      "culprit",
      "firstSeen",
      "id",
      "lastSeen",
      "level",
      "permalink",
      "projectId",
      "projectSlug",
      "shortId",
      "status",
      "title",
      "userCount",
    ].toSorted(),
  );
  expect(listed.text).not.toContain("4242");
  expect(listed.text).not.toContain("sntrys-");
  const read = f.sentry.calls.filter((entry) => entry.method === "listIssues").at(-1)!;
  expect(read.args).toMatchObject({ project: "101", organization: "acme", region: REGION });

  const detail = await bound.call("sentry_get_issue", { project: "101", issue: "5001" });
  expect(JSON.parse(detail.text).issue).toMatchObject({ id: "5001", projectId: "101" });

  const refusals = [
    await bound.call("sentry_list_issues", { project: "102" }),
    await bound.call("sentry_list_issues", { project: "201" }),
    await bound.call("sentry_list_issues", { project: "-1" }),
    await bound.call("sentry_list_issues", { project: "101", query: "project:102" }),
    await bound.call("sentry_list_issues", { project: "101", query: "!project:101 is:unresolved" }),
    await bound.call("sentry_get_issue", { project: "101", issue: "5002" }),
    await bound.call("sentry_get_issue", { project: "101", issue: "6001" }),
  ];
  for (const answer of refusals) expect(answer.isError).toBe(true);
  expect(refusals.map((answer) => answer.text).join(" ")).not.toMatch(/Payroll|Other org/);

  f.sentry.leak = true;
  const leaked = await bound.call("sentry_list_issues", { project: "101", query: "is:unresolved" });
  expect(leaked.isError).toBe(true);
  expect(leaked.text).not.toContain("Payroll");

  const elsewhere = await f.registry.bind(f.channel("openai"));
  expect(elsewhere.definitions).toEqual([]);
});

test("an admin widens the projects only after a test read passes", async () => {
  const f = await fixture();
  await f.install();
  const [view] = await f.connections.list(owner);
  const path = `/api/workspaces/sentry/${view!.id}/projects`;
  const blocked = await f.call("ua", "PUT", path, { projects: ["101", "201"] });
  expect(blocked.status).toBe(422);
  expect((await f.status()).connections[0]!.projects).toEqual(["101"]);
  const widened = await f.call("ua", "PUT", path, { projects: ["102", "101"] });
  expect(widened.status).toBe(200);
  expect(widened.body.projects).toEqual(["101", "102"]);
  expect((await f.call("um", "PUT", path, { projects: ["101"] })).status).toBe(403);
});

test("a project-limited service account is an explicit, validated fallback", async () => {
  const f = await fixture();
  const path = "/api/workspaces/sentry/service-account";
  const foreign = f.sentry.serviceAccount("other");
  const refused = await f.call("ua", "POST", path, { ...f.scope, token: foreign });
  expect(refused.status).toBe(422);
  expect((await f.status()).connections).toEqual([]);

  const token = f.sentry.serviceAccount("acme");
  const created = await f.call("ua", "POST", path, { ...f.scope, token });
  expect(created.status).toBe(201);
  expect(created.text).not.toContain(token);
  expect(created.body).toMatchObject({ identityKind: "provider_key", ready: true });
  await f.grant(String(created.body.id), "sentry.get_issue", "101");
  const bound = await f.registry.bind(f.channel());
  const detail = await bound.call("sentry_get_issue", { project: "101", issue: "5001" });
  expect(JSON.parse(detail.text).issue.title).toBe("Checkout timeout");
});

test("the HTTP client exchanges, renews with a signed JWT and stays on the region", async () => {
  const sent: { url: string; init: RequestInit }[] = [];
  const now = Date.UTC(2026, 11, 13);
  const answer = { token: "t1", refreshToken: "r1", expiresAt: "2026-12-13T08:00:00Z" };
  const api = openSentryApi({
    app: () => APP,
    now: () => now,
    fetch: async (url, init) => {
      sent.push({ url, init: init! });
      return Response.json(url.includes("/authorizations/") ? answer : [{ id: "1" }]);
    },
  });
  const signal = new AbortController().signal;
  expect(await api.exchange(INSTALL, "grant-1", signal)).toEqual({
    token: "t1",
    refreshToken: "r1",
    expiresAt: Date.parse(answer.expiresAt),
  });
  expect(sent[0]!.url).toBe(
    `https://sentry.io/api/0/sentry-app-installations/${INSTALL}/authorizations/`,
  );
  expect(JSON.parse(String(sent[0]!.init.body))).toEqual({
    grant_type: "authorization_code",
    code: "grant-1",
    client_id: APP.clientId,
    client_secret: APP.clientSecret,
  });
  expect(sent[0]!.init.redirect).toBe("error");

  await api.renew(INSTALL, signal);
  const jwt = String((sent[1]!.init.headers as Record<string, string>).authorization).replace(
    "Bearer ",
    "",
  );
  const [header, claims, signature] = jwt.split(".");
  expect(
    createHmac("sha256", APP.clientSecret).update(`${header}.${claims}`).digest("base64url"),
  ).toBe(signature!);
  expect(JSON.parse(Buffer.from(claims!, "base64url").toString())).toMatchObject({
    iss: APP.clientId,
    sub: APP.clientId,
    iat: now / 1000,
    exp: now / 1000 + 60,
  });
  expect(JSON.parse(String(sent[1]!.init.body))).toEqual({
    grant_type: "urn:sentry:params:oauth:grant-type:jwt-bearer",
  });
  expect(String(sent[1]!.init.body)).not.toContain(APP.clientSecret);

  const read = { region: "https://de.sentry.io", organization: "acme", token: "t1", signal };
  await api.listIssues({ ...read, project: "101", query: "is:unresolved", limit: 5 });
  const url = new URL(sent[2]!.url);
  expect(url.origin + url.pathname).toBe("https://de.sentry.io/api/0/organizations/acme/issues/");
  expect(url.searchParams.getAll("project")).toEqual(["101"]);
  await expect(
    api.listIssues({
      ...read,
      region: "https://evil.example",
      project: "101",
      query: "",
      limit: 1,
    }),
  ).rejects.toThrow();
  await expect(api.getIssue({ ...read, issue: "../../projects" })).rejects.toThrow();
  expect(sent).toHaveLength(3);
});
