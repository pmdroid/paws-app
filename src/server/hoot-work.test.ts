import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHootApp } from "../../test/plugin-sources";
import type { ConnectedApp } from "../plugins";
import { connectedAppRoutes } from "./connected-app";
import { packagedHoot } from "../../test/packaged-plugin";
import { createHash } from "node:crypto";
import {
  syncWorkspaceMember,
  getWorkItemSteps,
  personMergeRequiredSteps,
  itemOwnerUserIdSteps,
  reserveHootWrite,
  readSetting,
  setWorkGroupParent,
  webhookItemScopeSteps,
} from "../db";
import { saveAndStartSplitChildrenSteps, saveFollowUpsSteps } from "../follow-ups";
import { startWorkFromIssue } from "../work-start";
import { tempStore } from "../../test/pglite";
import { seed } from "../../test/pglite-fixtures";
import { issueWorkspaceSession, workspaceSessionCookie } from "../workspace";
import {
  createHootIntegration,
  HOOT_CONNECTION_PATH,
  HOOT_ISSUES_PATH,
  HOOT_LINK_CURRENT_PATH,
  loadHootIntegration,
} from "./hoot-integration";
import { LINK_EXCHANGE, LINK_START, USER_GRANT } from "./hoot-links";
import { HOOT_WORK_PATH } from "./hoot-work";

const token = "b".repeat(64);
const workspaceId = "workspace";
const origin = "https://paws.test";
const callback = "https://hoot.test/auth/paws/callback";
const sha = (v: string, encoding: "hex" | "base64url" = "hex") =>
  createHash("sha256").update(v).digest(encoding);
const env = {
  PAWS_HOOT_TOKEN_SHA256: sha(["paws-hoot-token-v3", workspaceId, callback, token].join("\0")),
  PAWS_HOOT_WORKSPACE_ID: workspaceId,
  PAWS_HOOT_CALLBACK_URL: callback,
  PAWS_PUBLIC_URL: origin,
};
const linearEnv = {
  PAWS_HOOT_ORGANIZATION_ID: "10000000-0000-4000-8000-000000000001",
  PAWS_HOOT_TEAM_ID: "10000000-0000-4000-8000-000000000002",
  PAWS_HOOT_PROJECT_ID: "10000000-0000-4000-8000-000000000003",
  PAWS_HOOT_LINEAR_CLIENT_ID: "fixture_issue_client",
};
const state = "s".repeat(43);
const proof = "p".repeat(43);
const code_challenge = sha(proof, "base64url");

let packaged: ConnectedApp;
let store: Awaited<ReturnType<typeof tempStore>>;
let ada: Awaited<ReturnType<typeof issueWorkspaceSession>>;
let elsewhere: Awaited<ReturnType<typeof issueWorkspaceSession>>;
let linearAda: Awaited<ReturnType<typeof issueWorkspaceSession>>;

beforeAll(async () => {
  packaged = await packagedHoot();
  store = await tempStore();
  const member = (workspace: string, userId: string) => ({
    workspaceId: workspace,
    userId,
    role: "member",
    source: "linear",
    active: 1,
    checkedAt: 1,
  });
  await seed(
    store.db,
    (q) =>
      q.orm.insert(q.t.workspace).values([
        { id: workspaceId, linearOrganizationId: "org", name: "Acme", createdAt: 1 },
        { id: "other-workspace", linearOrganizationId: "org-2", name: "Other", createdAt: 1 },
        {
          id: "linear-workspace",
          linearOrganizationId: linearEnv.PAWS_HOOT_ORGANIZATION_ID,
          name: "With Linear",
          createdAt: 1,
        },
      ]),
    (q) =>
      q.orm.insert(q.t.workspaceUser).values([
        { id: "ada", linearUserId: "linear-ada", name: "Ada", email: "ada@example.test" },
        { id: "eve", linearUserId: "linear-eve", name: "Eve", email: "eve@example.test" },
      ]),
    (q) =>
      q.orm
        .insert(q.t.workspaceMember)
        .values([
          member(workspaceId, "ada"),
          member("other-workspace", "eve"),
          member("linear-workspace", "ada"),
        ]),
    (q) =>
      q.orm.insert(q.t.workspaceUserTeam).values({
        workspaceId: "linear-workspace",
        userId: "ada",
        teamId: linearEnv.PAWS_HOOT_TEAM_ID,
      }),
    (q) =>
      q.orm.insert(q.t.repositoryCatalog).values({
        repository: "acme/widgets",
        owner: "acme",
        repo: "widgets",
        remoteUrl: "https://github.com/acme/widgets.git",
        defaultBranch: "main",
        refreshedAt: 1,
      }),
  );
  const now = Date.now();
  ada = await issueWorkspaceSession(store.db, { workspaceId, userId: "ada", now });
  elsewhere = await issueWorkspaceSession(store.db, {
    workspaceId: "other-workspace",
    userId: "eve",
    now,
  });
  linearAda = await issueWorkspaceSession(store.db, {
    workspaceId: "linear-workspace",
    userId: "ada",
    now,
  });
});
afterAll(async () => {
  await store?.close();
});

function route(
  config = loadHootIntegration(env)!,
  app: ConnectedApp = packaged,
  current = async () => true,
) {
  return createHootIntegration({
    config,
    app: { app, current },
    tracker: null,
    store: store.db,
    enabled: async () => true,
    member: async () => {
      throw new Error("A setup with no Linear values never asks Linear about a member.");
    },
  });
}

function service(path: string, body?: unknown, grant?: string, method?: string) {
  return new Request(origin + path, {
    method: method ?? (body !== undefined ? "POST" : "GET"),
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...(grant ? { [USER_GRANT]: grant } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const cookie = (session: typeof ada) => workspaceSessionCookie(session.token).split(";")[0]!;
const work = (request_id = "1".repeat(64), extra: Record<string, unknown> = {}) => ({
  request_id,
  title: "Fix the login page",
  description: "The button does nothing.",
  ...extra,
});

async function link(handle: ReturnType<typeof route>, session = ada) {
  const started = await handle(service(LINK_START, { state, code_challenge }));
  expect(started.status).toBe(200);
  const url = new URL(((await started.json()) as { authorization_url: string }).authorization_url);
  const screen = await handle(new Request(url.href, { headers: { cookie: cookie(session) } }));
  if (screen.status !== 200) return { status: screen.status, grant: null };
  const page = await screen.text();
  expect(page).not.toContain("Linear");
  expect(page).toContain("start work as you");
  const allowed = await handle(
    new Request(url.href, {
      method: "POST",
      headers: {
        origin,
        cookie: cookie(session),
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ csrf: session.session.csrfToken, decision: "allow" }),
    }),
  );
  expect(allowed.status).toBe(303);
  const target = new URL(allowed.headers.get("location")!);
  expect(target.origin + target.pathname).toBe(callback);
  expect(target.searchParams.get("state")).toBe(state);
  const exchanged = await handle(
    service(LINK_EXCHANGE, { code: target.searchParams.get("code"), code_verifier: proof }),
  );
  expect(exchanged.status).toBe(200);
  const { user_grant } = (await exchanged.json()) as { user_grant: string };
  return { status: 200, grant: user_grant };
}

test("a setup with no Linear values needs a workspace, and Linear values keep their own setup", () => {
  const config = loadHootIntegration(env)!;
  expect(config.linear).toBeNull();
  expect(config.workspaceId).toBe(workspaceId);
  expect(config.creates).toBe("paws_work");
  expect(() => loadHootIntegration({ ...env, PAWS_HOOT_WORKSPACE_ID: undefined })).toThrow();
  expect(() => loadHootIntegration({ ...env, PAWS_HOOT_CREATES: "linear_issue" })).toThrow();
  expect(() => loadHootIntegration({ ...env, PAWS_HOOT_CREATES: "tasks" })).toThrow();
  expect(() =>
    loadHootIntegration({ ...env, PAWS_HOOT_TEAM_ID: linearEnv.PAWS_HOOT_TEAM_ID }),
  ).toThrow();
  const withLinear = { ...env, ...linearEnv, PAWS_HOOT_WORKSPACE_ID: undefined };
  expect(loadHootIntegration(withLinear)!.creates).toBeNull();
  expect(loadHootIntegration({ ...withLinear, PAWS_HOOT_CREATES: "paws_work" })!.creates).toBe(
    "paws_work",
  );
  expect(() =>
    loadHootIntegration({ ...withLinear, PAWS_HOOT_WORKSPACE_ID: workspaceId }),
  ).toThrow();
});

test("with no tracker connected, a linked member starts Paws work through Hoot and gets its key and link", async () => {
  const handle = route();
  const connection = await handle(service(HOOT_CONNECTION_PATH));
  expect(await connection.json()).toEqual({ ok: true, creates: "paws_work" });
  expect((await handle(service(HOOT_WORK_PATH, work()))).status).toBe(401);

  const { grant } = await link(handle);
  expect(grant).toHaveLength(43);
  const current = await handle(service(HOOT_LINK_CURRENT_PATH, undefined, grant!, "GET"));
  expect(await current.json()).toEqual({ valid: true });

  const started = await handle(service(HOOT_WORK_PATH, work(), grant!));
  expect(started.status).toBe(200);
  const body = (await started.json()) as Record<string, string>;
  expect(body).toEqual({
    item_id: expect.stringMatching(/^[0-9A-Z]{26}$/),
    key: expect.any(String),
    status: "queued",
    url: `${origin}/dashboard/issues/${body.item_id}`,
  });

  const stored = await store.db.run(function* (q) {
    const item = yield* getWorkItemSteps(q, body.item_id!);
    return {
      item,
      owner: yield* itemOwnerUserIdSteps(q, body.item_id!),
      reviewOnly: yield* personMergeRequiredSteps(q, item!),
      scope: yield* webhookItemScopeSteps(q, {
        id: item!.id,
        sessionKey: item!.sessionKey,
        linearIssueId: item!.linearIssueId,
        projectId: null,
      }),
    };
  });
  expect(stored.item?.title).toBe("Fix the login page");
  expect(stored.item?.linearIssueId).toBeNull();
  expect(stored.item?.key).toBe(body.key!);
  expect(stored.owner).toBe("ada");
  // Invariant: Work Hoot starts never merges on its own, as with a Hoot issue.
  expect(stored.reviewOnly).toBe(true);
  expect(await readSetting(store.db, `person-merge:${body.item_id}`)).toBe("hoot");
  expect(await readSetting(store.db, `integration.hoot.write:${body.item_id}`)).toBe("hoot:work");
  expect(stored.scope).toEqual({ workspaceId, mapped: false });

  const again = await handle(service(HOOT_WORK_PATH, work(), grant!));
  expect(((await again.json()) as Record<string, string>).item_id).toBe(body.item_id!);
  const changed = await handle(
    service(HOOT_WORK_PATH, work("1".repeat(64), { title: "Something else" }), grant!),
  );
  expect(changed.status).toBe(409);

  const status = await handle(service(`${HOOT_WORK_PATH}/${body.item_id}`));
  expect(await status.json()).toEqual(body);
  expect((await handle(service(`${HOOT_WORK_PATH}/01JZ0000000000000000000000`))).status).toBe(404);
  expect((await handle(service(HOOT_ISSUES_PATH, work("2".repeat(64)), grant!))).status).toBe(409);
});

test("Hoot starts work in a connected repository and refuses one the workspace has not connected", async () => {
  const handle = route();
  const { grant } = await link(handle);
  const into = await handle(
    service(HOOT_WORK_PATH, work("3".repeat(64), { repository: "acme/widgets" }), grant!),
  );
  expect(into.status).toBe(200);
  const refused = await handle(
    service(HOOT_WORK_PATH, work("4".repeat(64), { repository: "acme/secret" }), grant!),
  );
  expect(refused.status).toBe(400);
  expect(
    (await handle(service(HOOT_WORK_PATH, work("5".repeat(64), { owner: "eve" }), grant!))).status,
  ).toBe(400);
});

test("steps, split parts and plugin issues that come from Hoot stay review-only", async () => {
  const handle = route();
  const { grant } = await link(handle);
  const started = await handle(service(HOOT_WORK_PATH, work("6".repeat(64)), grant!));
  const { item_id: originItemId } = (await started.json()) as { item_id: string };
  const actor = { workspaceId, userId: "ada" };
  const drafts = [
    { title: "Part", description: "Do it.", acceptanceCriteria: ["Done."], blockedBy: [] },
  ];
  const shared = { originItemId, drafts, actor, now: Date.now() };
  const children = await store.db.transaction(function* (q) {
    const plan = yield* saveFollowUpsSteps(q, { ...shared, kind: "plan", key: "plan:hoot" });
    const split = yield* saveAndStartSplitChildrenSteps(q, {
      ...shared,
      splitId: "hoot",
      repository: null,
    });
    if (!plan.ok || !split.ok) throw new Error("The children were not saved.");
    return [...plan.items, ...split.items].map((item) => item.id);
  });
  expect(children).toHaveLength(2);
  for (const id of children) {
    expect(await readSetting(store.db, `person-merge:${id}`)).toBe("hoot");
    expect(await readSetting(store.db, `integration.hoot.write:${id}`)).not.toBeNull();
    await setWorkGroupParent(store.db, id, null);
    expect((await handle(service(`${HOOT_WORK_PATH}/${id}`))).status).toBe(404);
  }

  const delegate = (externalId: string) =>
    startWorkFromIssue(store.db, {
      instance: "linear-one",
      eventKey: `delegated:${externalId}`,
      issue: { provider: "linear", externalId, key: externalId },
      brief: { key: externalId, title: "From Linear", description: null },
      owner: actor,
    });
  await reserveHootWrite(store.db, "hoot-filed", "digest");
  expect(await delegate("hoot-filed")).toEqual({ kind: "started" });
  expect(await delegate("person-filed")).toEqual({ kind: "started" });
  const verdicts = await store.db.run(function* (q) {
    const issues = yield* q.all(
      q.orm.select({ id: q.t.workItem.id, issue: q.t.workItem.issueExternalId }).from(q.t.workItem),
    );
    const found: Record<string, boolean> = {};
    for (const { id, issue } of issues)
      if (issue !== null || children.includes(id))
        found[issue ?? id] = yield* personMergeRequiredSteps(q, (yield* getWorkItemSteps(q, id))!);
    return found;
  });
  expect(verdicts).toEqual({
    [children[0]!]: true,
    [children[1]!]: true,
    "hoot-filed": true,
    "person-filed": false,
  });
});

test("only members of the configured workspace can link, and other work reads as not found", async () => {
  const handle = route();
  expect((await link(handle, elsewhere)).status).toBe(403);
  const unrelated = await store.db.run((q) =>
    q.all(q.orm.select({ id: q.t.workItem.id }).from(q.t.workItem)),
  );
  expect(unrelated.length).toBeGreaterThan(0);
  // Invariant: A different workspace's setup cannot read this workspace's Hoot work.
  const otherToken = "c".repeat(64);
  const other = createHootIntegration({
    config: loadHootIntegration({
      ...env,
      PAWS_HOOT_WORKSPACE_ID: "other-workspace",
      PAWS_HOOT_TOKEN_SHA256: sha(
        ["paws-hoot-token-v3", "other-workspace", callback, otherToken].join("\0"),
      ),
    })!,
    app: { app: packaged, current: async () => true },
    tracker: null,
    store: store.db,
    enabled: async () => true,
    member: async () => null,
  });
  const read = await other(
    new Request(`${origin}${HOOT_WORK_PATH}/${unrelated[0]!.id}`, {
      headers: { authorization: `Bearer ${otherToken}` },
    }),
  );
  expect(read.status).toBe(404);
  expect((await other(service(HOOT_CONNECTION_PATH))).status).toBe(401);
});

test("with Linear connected, Hoot stays off until Paws work is explicitly selected", async () => {
  const withLinear = { ...env, ...linearEnv, PAWS_HOOT_WORKSPACE_ID: undefined };
  const v2 = sha(
    [
      "paws-hoot-token-v2",
      linearEnv.PAWS_HOOT_ORGANIZATION_ID,
      linearEnv.PAWS_HOOT_TEAM_ID,
      linearEnv.PAWS_HOOT_PROJECT_ID,
      callback,
      linearEnv.PAWS_HOOT_LINEAR_CLIENT_ID,
      token,
    ].join("\0"),
  );
  const byDefault = loadHootIntegration({ ...withLinear, PAWS_HOOT_TOKEN_SHA256: v2 })!;
  const filing = createHootIntegration({
    config: byDefault,
    app: { app: packaged, current: async () => true },
    tracker: null,
    store: store.db,
    enabled: async () => true,
    member: async () => null,
  });
  expect((await filing(service(HOOT_CONNECTION_PATH))).status).toBe(409);

  const config = { ...byDefault, creates: "paws_work" as const };
  const checked: string[] = [];
  const handle = createHootIntegration({
    config,
    app: { app: packaged, current: async () => true },
    tracker: null,
    store: store.db,
    enabled: async () => true,
    member: async (scope, principal) => {
      checked.push(scope.teamId);
      return principal.workspaceId === "linear-workspace" && principal.userId === "ada"
        ? { ...principal, linearUserId: "linear-ada" }
        : null;
    },
  });
  // Security: The same bearer works, so switching the setting keeps the credential.
  expect(await (await handle(service(HOOT_CONNECTION_PATH))).json()).toEqual({
    ok: true,
    creates: "paws_work",
  });
  const { grant } = await link(handle, linearAda);
  expect(checked).toContain(linearEnv.PAWS_HOOT_TEAM_ID);
  const started = await handle(service(HOOT_WORK_PATH, work("6".repeat(64)), grant!));
  expect(started.status).toBe(200);
  const { item_id } = (await started.json()) as { item_id: string };
  expect((await handle(service(`${HOOT_WORK_PATH}/${item_id}`))).status).toBe(200);
  expect((await filing(service(`${HOOT_WORK_PATH}/${item_id}`))).status).toBe(409);
  expect((await handle(service(HOOT_ISSUES_PATH, work("7".repeat(64)), grant!))).status).toBe(409);
});

test("a connected app can start and read only its own marked work with a current grant", async () => {
  const secrets = await mkdtemp(join(tmpdir(), "app-test-"));
  try {
    let installed = true;
    const make = (id: string) => {
      const name = "@example/" + id;
      const app: ConnectedApp = {
        definition: {
          kind: "connected-app",
          name: id,
          implementationVersion: "1.0.0",
          apiVersion: 1,
          configSchema: false,
          needs: [],
        },
        async handle({ path, body }, host) {
          if (!(await host.member())) return Response.json({}, { status: 403 });
          if (path === "/work") return host.start(body);
          if (path === "/save") {
            await host.put("private sample value");
            return Response.json({}, { headers: { "set-cookie": "unsafe=1" } });
          }
          if (path === "/take") return Response.json(await host.take());
          return host.status(path.slice("/work/".length));
        },
      };
      const prefix = "PAWS_APP_" + id.toUpperCase() + "_";
      const routes = connectedAppRoutes(
        store.db,
        [{ app, id, package: name, current: async () => installed }],
        {
          PAWS_PUBLIC_URL: origin,
          [prefix + "WORKSPACE_ID"]: workspaceId,
          [prefix + "CALLBACK_URL"]: callback,
          [prefix + "TOKEN_SHA256"]: sha(
            ["paws-app-v1", name, id, workspaceId, callback, token].join("\0"),
          ),
        },
        secrets,
      );
      return async (request: Request) =>
        routes(new Request(request.url.replace("/hoot/", "/" + id + "/"), request))!;
    };
    const sample = make("sample");
    for (let n = 0; n < 61; n++)
      expect((await sample(new Request(origin + HOOT_WORK_PATH))).status).toBe(401);
    const other = make("second");
    const grant = (await link(sample)).grant!;
    const otherGrant = (await link(other)).grant!;
    expect((await link(sample, elsewhere)).grant).toBeNull();
    expect((await sample(service(HOOT_WORK_PATH, work(), otherGrant))).status).toBe(401);
    expect(
      (await sample(service(HOOT_WORK_PATH, work(undefined, { userId: "eve" }), grant))).status,
    ).toBe(400);
    expect(
      (await sample(service(HOOT_WORK_PATH, work(undefined, { autoMerge: true }), grant))).status,
    ).toBe(400);
    const start = () => sample(service(HOOT_WORK_PATH, work(), grant));
    const first = await start();
    expect(first.status).toBe(200);
    const { item_id: id } = (await first.json()) as { item_id: string };
    expect(await (await start()).json()).toMatchObject({ item_id: id });
    expect(
      await store.db.run(function* (q) {
        const item = yield* getWorkItemSteps(q, id);
        return yield* personMergeRequiredSteps(q, item!);
      }),
    ).toBe(true);
    const read = (g: string) => service(HOOT_WORK_PATH + "/" + id, undefined, g);
    expect((await sample(read(grant))).status).toBe(200);
    installed = false;
    expect((await sample(read(grant))).status).toBe(404);
    installed = true;
    expect((await other(read(otherGrant))).status).toBe(404);
    expect((await route()(read(grant))).status).toBe(404);
    const save = await sample(service(HOOT_WORK_PATH.replace("/work", "/save"), {}, grant));
    expect(save.status).toBe(200);
    expect(save.headers.has("set-cookie")).toBe(false);
    const settings = await store.db.run((q) => q.all(q.orm.select().from(q.t.setting)));
    expect(JSON.stringify(settings)).not.toContain("private sample value");
    const take = () => sample(service(HOOT_WORK_PATH.replace("/work", "/take"), {}, grant));
    expect(await (await take()).json()).toBe("private sample value");
    expect(await (await take()).json()).toBeNull();
    expect(
      (
        await connectedAppRoutes(
          store.db,
          [],
          {},
          secrets,
        )(service("/api/integrations/sample/v1/work"))
      )?.status,
    ).toBe(404);
    await syncWorkspaceMember(store.db, {
      workspaceId,
      userId: "ada",
      role: "member",
      active: false,
      teamIds: [],
      now: Date.now(),
    });
    expect((await start()).status).toBe(401);
    expect((await sample(read(grant))).status).toBe(401);
  } finally {
    await syncWorkspaceMember(store.db, {
      workspaceId,
      userId: "ada",
      role: "member",
      active: true,
      teamIds: [],
      now: Date.now(),
    });
    await rm(secrets, { recursive: true, force: true });
  }
});

test("a link and a work item from bundled Hoot survive the switch to the package", async () => {
  const bundled = route(undefined, createHootApp());
  const renewed = await issueWorkspaceSession(store.db, {
    workspaceId,
    userId: "ada",
    now: Date.now(),
  });
  const { grant } = await link(bundled, renewed);
  expect(grant).toHaveLength(43);
  const created = await bundled(service(HOOT_WORK_PATH, work("e".repeat(64)), grant!));
  expect(created.status).toBe(200);
  const { item_id } = (await created.json()) as { item_id: string };
  const paths: string[] = [];
  const installed = route(undefined, {
    ...packaged,
    async handle(req, host) {
      paths.push(req.path);
      return packaged.handle(req, host);
    },
  });
  expect((await installed(service(HOOT_LINK_CURRENT_PATH, undefined, grant!))).status).toBe(200);
  expect((await installed(service(HOOT_WORK_PATH + "/" + item_id))).status).toBe(200);
  const resumed = await installed(service(HOOT_WORK_PATH, work("e".repeat(64)), grant!));
  expect(await resumed.json()).toMatchObject({ item_id });
  expect(paths).toEqual(["/links/current", "/work/" + item_id, "/work"]);
  const removed = route(undefined, packaged, async () => false);
  expect((await removed(service(HOOT_CONNECTION_PATH))).status).toBe(404);
  const foreign = service(HOOT_CONNECTION_PATH);
  foreign.headers.set("origin", "https://elsewhere.test");
  expect((await installed(foreign)).status).toBe(400);

  const limited = route(undefined, {
    ...packaged,
    async handle() {
      return Response.json({});
    },
  });
  const post = (description: string) =>
    limited(service(HOOT_WORK_PATH, work(undefined, { description }), grant!));
  expect((await post("x".repeat(65536))).status).toBe(400);
  for (let n = 0; n < 12; n++) expect((await post("First request")).status).toBe(200);
  expect((await post("Blocked request")).status).toBe(429);

  const entered = Promise.withResolvers<Parameters<ConnectedApp["handle"]>[1]>();
  const stalled = route(undefined, {
    ...packaged,
    handle(_request, host) {
      entered.resolve(host);
      return new Promise<Response>(() => {});
    },
  });
  const controller = new AbortController();
  const req = service(HOOT_WORK_PATH, work("a".repeat(64)), grant!);
  const pending = stalled(new Request(req, { signal: controller.signal }));
  const host = await entered.promise;
  controller.abort();
  expect((await pending).status).toBe(503);
  expect(await host.member()).toBe(false);
  expect((await host.start({})).status).toBe(401);
});
