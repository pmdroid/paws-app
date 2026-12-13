import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  pawsPaths,
  readCustomMcpConnections,
  readSlackAgentGate,
  useSettingsStore,
  writeExperimentalSettings,
} from "../src/config";
import { openConnections } from "../src/connections";
import { ulid } from "../src/core";
import {
  mcpHostTools,
  mcpServerHeaders,
  mcpToolSource,
  readMcpServers,
  writeMcpServers,
} from "../src/mcp-servers";
import { handleMcpServersSettingsRequest } from "../src/settings";
import { openToolGrants, type ToolContext } from "../src/tool-grants";
import { openToolRegistry } from "../src/tool-registry";
import { tempHome } from "./helpers";
import { sqlRun, tempStore } from "./pglite";
import { sectionSettings } from "./saved-settings";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const LEGACY = "Bearer legacy-header-value";
const SCOPED = "scoped-token-value";
const object = (properties: Record<string, unknown>, required = ["project"]) => ({
  type: "object",
  properties,
  required,
});
const project = { project: { type: "string" }, query: { type: "string" } };
const CATALOG = [
  { name: "search_issues", inputSchema: object(project), annotations: { readOnlyHint: true } },
  {
    name: "get_and_purge",
    inputSchema: object(project),
    annotations: { readOnlyHint: true, destructiveHint: true },
  },
  {
    name: "read_big",
    inputSchema: object({ ...project, notes: { type: "string", description: "x".repeat(5000) } }),
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_unscoped",
    inputSchema: object({ query: { type: "string" } }, []),
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_broken",
    inputSchema: object({ project: { type: "string", pattern: "(" } }),
    annotations: { readOnlyHint: true },
  },
  { name: "get_event", inputSchema: object(project), annotations: { readOnlyHint: true } },
  { name: "Get-Event", inputSchema: object(project), annotations: { readOnlyHint: true } },
  { name: "delete_issue", inputSchema: object(project), annotations: { readOnlyHint: true } },
];

function fakeMcp() {
  const seen: { tool: string; authorization: string | null }[] = [];
  const fetch = async (url: string | URL, init?: RequestInit) => {
    const request = new Request(String(url), init);
    const authorization = request.headers.get("authorization");
    if (authorization !== LEGACY && authorization?.startsWith("Bearer scoped-") !== true)
      return new Response("unauthorized", { status: 401 });
    const server = new Server({ name: "fake", version: "1" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: CATALOG }));
    server.setRequestHandler(CallToolRequestSchema, async (call) => {
      seen.push({ tool: call.params.name, authorization });
      const args = call.params.arguments ?? {};
      return { content: [{ type: "text", text: `issues in ${String(args.project)}` }] };
    });
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(request);
  };
  return { fetch, seen };
}

async function setup() {
  const home = tempHome();
  const { db, close } = await tempStore();
  const settings = await useSettingsStore(home, sectionSettings(db));
  cleanups.push(close, () => {
    settings.release();
    rmSync(home, { recursive: true, force: true });
  });
  const [w1, w2, maya] = [ulid(), ulid(), ulid()];
  const at = Date.now();
  await db.run(function* (q) {
    for (const id of [w1, w2])
      yield* q.exec(
        q.orm
          .insert(q.t.workspace)
          .values({ id, linearOrganizationId: `org-${id}`, name: id, createdAt: at }),
      );
    yield* q.exec(
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: maya, linearUserId: `lin-${maya}`, name: "Maya", email: "maya@acme.test" }),
    );
    yield* q.exec(
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId: w1,
        userId: maya,
        role: "member",
        source: "manual",
        active: 1,
        checkedAt: at,
      }),
    );
  });
  const approve = (revision: number) =>
    sqlRun(
      db,
      "INSERT INTO setting(key, value, updated_at) VALUES (?, ?, 0) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      [
        `slack.channel:${w1}`,
        JSON.stringify({ teamId: "T0ONE", channelId: "C0ONE", generation: 1, revision }),
      ],
    );
  await approve(1);
  const slackOn = async () => (await readSlackAgentGate(home)).enabled;
  const connections = openConnections({
    db,
    secretsDir: pawsPaths(home).secretsDir,
    enabled: slackOn,
  });
  const grants = openToolGrants({ db, connections, enabled: slackOn });
  const mcp = fakeMcp();
  const connection = { fetch: mcp.fetch, timeoutMs: 2_000 };
  const registry = openToolRegistry({
    grants,
    connections,
    enabled: slackOn,
    sources: [
      mcpToolSource({
        store: db,
        connections,
        enabled: () => readCustomMcpConnections(home),
        connection,
      }),
    ],
  });
  const call = async (
    method: string,
    path: string,
    body?: unknown,
    options: { workspaceId?: string; private?: boolean } = {},
  ) => {
    const response = (await handleMcpServersSettingsRequest(
      new Request(`http://127.0.0.1:8787/api/settings/mcp-servers${path}`, {
        method,
        headers: { "content-type": "application/json", "x-paws-csrf": "csrf" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      {
        home,
        store: db,
        csrfToken: "csrf",
        role: "admin",
        workspaceId: options.workspaceId ?? w1,
        userId: maya,
        connections,
        ...(options.private ? {} : { connection }),
        audit: async () => undefined,
      },
    ))!;
    // oxlint-disable-next-line typescript/no-explicit-any
    const view = (await response.json()) as Record<string, any>;
    return { status: response.status, body: view };
  };
  const planning = (workspaceId = w1): ToolContext => ({
    workspaceId,
    actor: { kind: "member", memberId: maya },
    destination: { kind: "planning" },
    modelProvider: "runner",
    requestId: "req-plan",
  });
  const channel: ToolContext = {
    workspaceId: w1,
    actor: { kind: "slack_channel", teamId: "T0ONE", slackUserId: "ULEO" },
    destination: {
      kind: "slack_channel",
      teamId: "T0ONE",
      channelId: "C0ONE",
      external: false,
      generation: 1,
      revision: 1,
    },
    modelProvider: "anthropic",
    requestId: "req-chat",
  };
  const dm: ToolContext = { ...channel, destination: { kind: "slack_dm" } };
  return {
    home,
    db,
    w1,
    w2,
    maya,
    approve,
    connections,
    grants,
    mcp,
    connection,
    registry,
    call,
    planning,
    channel,
    dm,
  };
}

const LEGACY_SERVER = {
  name: "Sentry",
  url: "https://mcp.sentry.example/mcp",
  headerNames: ["Authorization"],
  headers: { Authorization: LEGACY },
  allowedTools: ["search_issues", "read_big", "get_unscoped", "get_broken"],
  slackChannel: false,
};
const CONFIRM = {
  confirmOwnership: true,
  confirmResourcePolicy: true,
  resourceArgument: "project",
  accessToken: `scoped-${SCOPED}`,
};
const names = async (bound: Promise<{ definitions: readonly { name: string }[] }>) =>
  (await bound).definitions.map((entry) => entry.name);

test("with either switch off no scoped MCP access exists, and the legacy path stays unchanged", async () => {
  const s = await setup();
  await writeExperimentalSettings(s.home, { mcpServers: true });
  expect((await s.call("PUT", "/sentry", LEGACY_SERVER)).status).toBe(200);
  const legacy = { workspaceId: s.w1, home: s.home, store: s.db, ...s.connection };
  const before = await mcpHostTools({ ...legacy, surface: "code" });

  for (const flags of [
    { slackAgent: false, mcpServers: true },
    { slackAgent: true, mcpServers: false },
  ]) {
    await writeExperimentalSettings(s.home, flags);
    expect((await s.call("GET", "/sentry/connection")).status).toBe(404);
    expect((await s.call("PUT", "/sentry/connection", CONFIRM)).status).toBe(404);
    expect((await s.call("GET", "")).body.servers[0]).not.toHaveProperty("reference");
    expect(await names(s.registry.bind(s.planning()))).toEqual([]);
  }

  await writeExperimentalSettings(s.home, { slackAgent: false, mcpServers: true });
  const after = await mcpHostTools({ ...legacy, surface: "code" });
  expect(after.definitions).toEqual(before.definitions);
  expect(after.definitions.map((entry) => entry.name)).toEqual([
    "sentry__search_issues",
    "sentry__read_big",
    "sentry__get_unscoped",
    "sentry__get_broken",
  ]);
  expect((await after.call("sentry__search_issues", { project: "web" })).text).toBe(
    "issues in web",
  );
  expect(s.mcp.seen.at(-1)!.authorization).toBe(LEGACY);
});

test("an admin confirms a legacy server, the catalog and a real read are separate, and grants decide each call", async () => {
  const s = await setup();
  await writeExperimentalSettings(s.home, { mcpServers: true, slackAgent: true });
  await s.call("PUT", "/sentry", LEGACY_SERVER);
  const listed = await s.call("GET", "");
  expect(listed.body.servers[0].reference).toEqual({
    eligible: true,
    reason: null,
    confirmed: false,
  });

  const { confirmOwnership: _, ...unconfirmed } = CONFIRM;
  expect((await s.call("PUT", "/sentry/connection", unconfirmed)).body.error).toContain(
    "owns the credential",
  );
  const confirmed = await s.call("PUT", "/sentry/connection", CONFIRM);
  expect(confirmed.status).toBe(200);
  expect(confirmed.body.confirmed.catalog).toMatchObject({ ok: true, current: true, error: null });
  expect(confirmed.body.confirmed.readTest).toBeNull();
  expect(confirmed.body.offered).toEqual([
    { tool: "search_issues", name: "sentry_search_issues", operation: "sentry.search_issues" },
  ]);
  expect(confirmed.body.skipped).toEqual([
    { server: "sentry", tool: "read_big", reason: "its input schema is over 4 KiB" },
    {
      server: "sentry",
      tool: "get_unscoped",
      reason: "its input schema doesn't require the project string",
    },
    { server: "sentry", tool: "get_broken", reason: "its input schema is malformed" },
  ]);
  expect(confirmed.body.blocked).toBe("Run a read test before agents can use this server.");
  expect(JSON.stringify(confirmed.body)).not.toContain(SCOPED);
  expect(mcpServerHeaders.read(s.home, "sentry")).toEqual({ Authorization: LEGACY });

  const connectionId = confirmed.body.confirmed.connectionId as string;
  await s.grants.grant(s.w1, {
    connectionId,
    destination: "planning",
    operation: "sentry.search_issues",
    resource: "web",
    modelProvider: "runner",
  });
  expect(await names(s.registry.bind(s.planning()))).toEqual([]);

  const failed = await s.call("POST", "/sentry/connection/test", {
    tool: "search_issues",
    arguments: { project: 7 },
  });
  expect(failed.body.readTest).toMatchObject({ ok: false });
  expect(failed.body.blocked).toBe("The last read test failed. Run it again.");
  const passed = await s.call("POST", "/sentry/connection/test", {
    tool: "search_issues",
    arguments: { project: "web" },
  });
  expect(passed.body.readTest).toMatchObject({ ok: true, tool: "search_issues" });
  expect(passed.body.confirmed.readTest).toMatchObject({ ok: true, current: true });
  expect(passed.body.blocked).toBeNull();
  expect(s.mcp.seen.at(-1)).toEqual({
    tool: "search_issues",
    authorization: `Bearer scoped-${SCOPED}`,
  });

  const bound = await s.registry.bind(s.planning());
  expect(bound.definitions.map((entry) => entry.name)).toEqual(["sentry_search_issues"]);
  const answer = await bound.call("sentry_search_issues", { project: "web" });
  expect(answer).toEqual({ text: '{"content":[{"type":"text","text":"issues in web"}]}' });
  expect(s.mcp.seen.at(-1)!.authorization).toBe(`Bearer scoped-${SCOPED}`);
  expect(await bound.call("sentry_search_issues", { project: "api" })).toEqual({
    text: "Paws isn't allowed to read that here.",
    isError: true,
  });

  await s.grants.grant(s.w1, {
    connectionId,
    destination: "slack_channel",
    teamId: "T0ONE",
    channelId: "C0ONE",
    operation: "sentry.search_issues",
    resource: "web",
    modelProvider: "anthropic",
  });
  expect(await names(s.registry.bind(s.channel))).toEqual(["sentry_search_issues"]);
  expect(await names(s.registry.bind(s.dm))).toEqual([]);
  const direct = await mcpHostTools({
    workspaceId: s.w1,
    surface: "slack",
    slackDirect: true,
    home: s.home,
    store: s.db,
    ...s.connection,
  });
  expect(direct.definitions.map((entry) => entry.name)).toContain("sentry__search_issues");
  await direct.call("sentry__search_issues", { project: "web" });
  expect(s.mcp.seen.at(-1)!.authorization).toBe(LEGACY);
});

test("an origin, workspace, policy, credential revision, membership or grant change stops old catalogs and calls", async () => {
  const s = await setup();
  await writeExperimentalSettings(s.home, { mcpServers: true, slackAgent: true });
  await s.call("PUT", "/sentry", LEGACY_SERVER);
  const confirmed = await s.call("PUT", "/sentry/connection", CONFIRM);
  const connectionId = confirmed.body.confirmed.connectionId as string;
  const readTest = () =>
    s.call("POST", "/sentry/connection/test", {
      tool: "search_issues",
      arguments: { project: "web" },
    });
  await readTest();
  const grant = await s.grants.grant(s.w1, {
    connectionId,
    destination: "planning",
    operation: "sentry.search_issues",
    resource: "web",
    modelProvider: "runner",
  });
  await s.grants.grant(s.w1, {
    connectionId,
    destination: "slack_channel",
    teamId: "T0ONE",
    channelId: "C0ONE",
    operation: "sentry.search_issues",
    resource: "web",
    modelProvider: "anthropic",
  });
  const read = async (context = s.planning()) => {
    const bound = await s.registry.bind(context);
    return {
      bound,
      ok: async () =>
        (await bound.call("sentry_search_issues", { project: "web" })).isError !== true,
    };
  };

  expect(await names(s.registry.bind(s.planning(s.w2)))).toEqual([]);

  const shared = { workspaceId: s.w1, memberId: null };
  let held = await read();
  const view = await s.connections.get(shared, connectionId);
  await s.connections.rotate(
    shared,
    connectionId,
    view.revision,
    { accessToken: "scoped-rotated", refreshToken: null, expiresAt: null },
    null,
  );
  expect(await held.ok()).toBe(false);
  expect(await names(s.registry.bind(s.planning()))).toEqual([]);
  const stale = await s.call("GET", "/sentry/connection");
  expect(stale.body.confirmed.catalog.current).toBe(false);
  await s.call("POST", "/sentry/connection/refresh", {});
  const refreshed = (await s.call("GET", "/sentry/connection")).body;
  expect([refreshed.confirmed.catalog.current, refreshed.confirmed.readTest]).toEqual([true, null]);
  await readTest();
  held = await read();
  expect(await held.ok()).toBe(true);
  expect(s.mcp.seen.at(-1)!.authorization).toBe("Bearer scoped-rotated");

  const policy = await s.call("PUT", "/sentry/connection", {
    ...CONFIRM,
    accessToken: undefined,
    connectionId,
    resourceArgument: "query",
  });
  expect(policy.status).toBe(200);
  expect(await held.ok()).toBe(false);
  await s.call("PUT", "/sentry/connection", { ...CONFIRM, accessToken: undefined, connectionId });
  await readTest();
  held = await read();
  expect(await held.ok()).toBe(true);

  const channel = await read(s.channel);
  expect(await channel.ok()).toBe(true);
  await s.approve(2);
  expect(await channel.ok()).toBe(false);

  await sqlRun(s.db, "DELETE FROM workspace_member WHERE user_id = ?", [s.maya]);
  expect(await held.ok()).toBe(false);
  expect(await names(s.registry.bind(s.planning()))).toEqual([]);
  await s.db.run(function* (q) {
    yield* q.exec(
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId: s.w1,
        userId: s.maya,
        role: "member",
        source: "manual",
        active: 1,
        checkedAt: Date.now(),
      }),
    );
  });
  expect(await held.ok()).toBe(true);

  await s.grants.revoke(s.w1, grant.id);
  expect(await held.ok()).toBe(false);
  await s.grants.grant(s.w1, {
    connectionId,
    destination: "planning",
    operation: "sentry.search_issues",
    resource: "web",
    modelProvider: "runner",
  });
  held = await read();
  expect(await held.ok()).toBe(true);

  await writeExperimentalSettings(s.home, { mcpServers: false });
  expect(await held.ok()).toBe(false);
  await writeExperimentalSettings(s.home, { mcpServers: true });

  const calls = s.mcp.seen.length;
  await s.call("PUT", "/sentry", { ...LEGACY_SERVER, url: "https://elsewhere.example/mcp" });
  expect(await held.ok()).toBe(false);
  expect(s.mcp.seen.length).toBe(calls);
  expect((await s.call("GET", "/sentry/connection")).body.blocked).toBe(
    "The server's URL changed. Confirm it again.",
  );
  expect(await names(s.registry.bind(s.planning()))).toEqual([]);
});

test("conflicting names, destructive names, multi-header servers and private URLs fail safely", async () => {
  const s = await setup();
  await writeExperimentalSettings(s.home, { mcpServers: true, slackAgent: true });
  await s.call("PUT", "/sentry", LEGACY_SERVER);
  await writeMcpServers(s.db, (all) =>
    all.map((server) => ({
      ...server,
      allowedTools: ["search_issues", "get_and_purge", "get_event", "Get-Event", "delete_issue"],
    })),
  );
  const confirmed = await s.call("PUT", "/sentry/connection", CONFIRM);
  expect(confirmed.body.offered.map((entry: { tool: string }) => entry.tool)).toEqual([
    "search_issues",
  ]);
  expect(confirmed.body.skipped).toEqual([
    {
      server: "sentry",
      tool: "get_and_purge",
      reason: "the server doesn't mark it read-only, or marks it destructive",
    },
    {
      server: "sentry",
      tool: "delete_issue",
      reason: "its name doesn't start with get, list, search or read",
    },
    {
      server: "sentry",
      tool: "get_event",
      reason: "another tool would share the name sentry_get_event",
    },
    {
      server: "sentry",
      tool: "Get-Event",
      reason: "another tool would share the name sentry_get_event",
    },
  ]);

  await s.call("PUT", "/datadog", {
    ...LEGACY_SERVER,
    name: "Datadog",
    url: "https://mcp.datadog.example/mcp",
    headerNames: ["DD-API-KEY", "DD-APPLICATION-KEY"],
    headers: { "DD-API-KEY": "a", "DD-APPLICATION-KEY": "b" },
    allowedTools: [],
  });
  const many = await s.call("PUT", "/datadog/connection", CONFIRM);
  expect(many.status).toBe(400);
  expect(many.body.error).toContain("several static headers");
  expect((await s.call("GET", "/datadog/connection")).body.reference.eligible).toBe(false);

  const servers = await readMcpServers(s.db);
  await writeMcpServers(s.db, () => [
    ...servers,
    { ...servers[0]!, id: "local", name: "Local", url: "https://127.0.0.1/mcp" },
  ]);
  const local = await s.call(
    "PUT",
    "/local/connection",
    { ...CONFIRM, accessToken: "scoped-local" },
    { private: true },
  );
  expect(local.status).toBe(200);
  expect(local.body.confirmed.catalog).toMatchObject({
    ok: false,
    error: "Local could not be reached",
  });
  expect(local.body.offered).toEqual([]);
});
