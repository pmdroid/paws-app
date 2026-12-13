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
import { mcpToolSource, openMachineTokens, writeScopedMcpServers } from "../src/mcp-servers";
import { handleMcpServersSettingsRequest } from "../src/settings";
import { openToolGrants, type ToolContext } from "../src/tool-grants";
import { openToolRegistry } from "../src/tool-registry";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { sectionSettings } from "./saved-settings";
import { waitFor } from "./wait-for";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const MCP = "https://mcp.acme.example";
const ISSUER = "https://auth.acme.example";
const SECRET = "client-secret-value";
const INSTALLER = "Bearer installer-header-token";

type Auth = {
  prmIssuers: string[];
  prmResource: string;
  issuer: string;
  tokenEndpoint: string;
  grants: string[];
  clients: Map<string, string>;
  redirectMetadata: boolean;
  jwtAudience: string | null;
};

function fakeServer() {
  const auth: Auth = {
    prmIssuers: [ISSUER],
    prmResource: `${MCP}/mcp`,
    issuer: ISSUER,
    tokenEndpoint: `${ISSUER}/token`,
    grants: ["client_credentials"],
    clients: new Map([["paws-acme", SECRET]]),
    redirectMetadata: false,
    jwtAudience: null,
  };
  const live = new Map<string, string>();
  const tokenRequests: { clientId: string; resource: string | null; grant: string | null }[] = [];
  const seen: { tool: string; authorization: string | null }[] = [];
  const paths: string[] = [];
  let hold: Promise<void> | null = null;
  let issued = 0;

  const fetch = async (url: string | URL, init?: RequestInit) => {
    const request = new Request(String(url), init);
    const target = new URL(request.url);
    paths.push(`${target.origin}${target.pathname}`);
    const json = (body: unknown, status = 200) => Response.json(body, { status });
    if (target.origin === MCP && target.pathname === "/.well-known/oauth-protected-resource/mcp")
      return json({ resource: auth.prmResource, authorization_servers: auth.prmIssuers });
    if (target.origin === ISSUER && target.pathname === "/.well-known/oauth-authorization-server") {
      if (auth.redirectMetadata)
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil.example/meta" },
        });
      return json({
        issuer: auth.issuer,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: auth.tokenEndpoint,
        response_types_supported: ["code"],
        grant_types_supported: auth.grants,
        token_endpoint_auth_methods_supported: ["client_secret_basic"],
      });
    }
    if (target.origin === ISSUER && target.pathname === "/token") {
      const body = new URLSearchParams(await request.text());
      const basic = request.headers.get("authorization") ?? "";
      const [id, secret] = Buffer.from(basic.replace(/^Basic /, ""), "base64")
        .toString()
        .split(":")
        .map(decodeURIComponent) as [string, string];
      tokenRequests.push({
        clientId: id,
        resource: body.get("resource"),
        grant: body.get("grant_type"),
      });
      if (hold !== null) await hold;
      if (auth.clients.get(id) !== secret) return json({ error: "invalid_client" }, 401);
      issued++;
      const opaque = `mt-${issued}`;
      const token =
        auth.jwtAudience === null
          ? opaque
          : [
              Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url"),
              Buffer.from(JSON.stringify({ aud: auth.jwtAudience, iss: ISSUER })).toString(
                "base64url",
              ),
              opaque,
            ].join(".");
      live.set(token, id);
      return json({ access_token: token, token_type: "Bearer", expires_in: 600 });
    }
    if (target.pathname === "/mcp") {
      const authorization = request.headers.get("authorization");
      const token = authorization?.replace(/^Bearer /, "") ?? "";
      const client = live.get(token);
      const installer = authorization === INSTALLER;
      if (!installer && (client === undefined || !auth.clients.has(client)))
        return new Response("unauthorized", { status: 401 });
      const server = new Server({ name: "fake", version: "1" }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [
          {
            name: "search_issues",
            inputSchema: {
              type: "object",
              properties: { project: { type: "string" } },
              required: ["project"],
            },
            annotations: { readOnlyHint: true },
          },
        ],
      }));
      server.setRequestHandler(CallToolRequestSchema, async (call) => {
        seen.push({ tool: call.params.name, authorization });
        return {
          content: [{ type: "text", text: `issues in ${String(call.params.arguments?.project)}` }],
        };
      });
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      await server.connect(transport);
      return transport.handleRequest(request);
    }
    return new Response("not found", { status: 404 });
  };
  return {
    fetch,
    auth,
    seen,
    paths,
    tokenRequests,
    revokeTokens: () => live.clear(),
    holdTokens() {
      let release = () => {};
      hold = new Promise<void>((resolve) => {
        release = () => {
          hold = null;
          resolve();
        };
      });
      return () => release();
    },
  };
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
    for (const workspaceId of [w1, w2])
      yield* q.exec(
        q.orm.insert(q.t.workspaceMember).values({
          workspaceId,
          userId: maya,
          role: "member",
          source: "manual",
          active: 1,
          checkedAt: at,
        }),
      );
  });
  await writeExperimentalSettings(home, { mcpServers: true, slackAgent: true });
  const slackOn = async () => (await readSlackAgentGate(home)).enabled;
  const connections = openConnections({
    db,
    secretsDir: pawsPaths(home).secretsDir,
    enabled: slackOn,
  });
  const grants = openToolGrants({ db, connections, enabled: slackOn });
  const server = fakeServer();
  const connection = { fetch: server.fetch, timeoutMs: 2_000 };
  let clock = Date.now();
  const tokens = openMachineTokens({ now: () => clock });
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
        machineTokens: tokens,
      }),
    ],
  });
  const call = async (method: string, path: string, body?: unknown, workspaceId = w1) => {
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
        workspaceId,
        userId: maya,
        connections,
        connection,
        audit: async () => undefined,
      },
    ))!;
    const view: ReturnType<typeof JSON.parse> = await response.json();
    return { status: response.status, body: view };
  };
  const planning = (workspaceId = w1): ToolContext => ({
    workspaceId,
    actor: { kind: "member", memberId: maya },
    destination: { kind: "planning" },
    modelProvider: "runner",
    requestId: "req-plan",
  });
  const ready = async (workspaceId = w1, confirm: Record<string, unknown> = CONFIRM) => {
    const confirmed = await call("PUT", "/acme/connection", confirm, workspaceId);
    const connectionId = confirmed.body.confirmed?.connectionId as string;
    const tested = await call(
      "POST",
      "/acme/connection/test",
      { tool: "search_issues", arguments: { project: "web" } },
      workspaceId,
    );
    await grants.grant(workspaceId, {
      connectionId,
      destination: "planning",
      operation: "acme.search_issues",
      resource: "web",
      modelProvider: "runner",
    });
    return { confirmed, tested, connectionId };
  };
  const read = async (workspaceId = w1) => {
    const bound = await registry.bind(planning(workspaceId));
    return bound.call("acme_search_issues", { project: "web" });
  };
  await call("PUT", "/acme", SERVER);
  server.paths.length = 0;
  return {
    home,
    db,
    w1,
    w2,
    connections,
    grants,
    server,
    registry,
    call,
    planning,
    ready,
    read,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const SERVER = {
  name: "Acme",
  url: `${MCP}/mcp`,
  headerNames: ["Authorization"],
  headers: { Authorization: INSTALLER },
  allowedTools: ["search_issues"],
};
const CONFIRM = {
  confirmOwnership: true,
  confirmResourcePolicy: true,
  resourceArgument: "project",
  scheme: "client_credentials",
  issuer: ISSUER,
  clientId: "paws-acme",
  clientSecret: SECRET,
};
const OK = { text: '{"content":[{"type":"text","text":"issues in web"}]}' };
const REFUSED = { text: "Paws could not read that.", isError: true };
const NO_TOOLS = { text: "Paws has no tools for this request.", isError: true };

test("a compatible server is discovered, read with a client_credentials token and renewed once at a time", async () => {
  const s = await setup();
  const { confirmed, tested } = await s.ready();
  expect(confirmed.status).toBe(200);
  expect(confirmed.body.confirmed).toMatchObject({
    scheme: "client_credentials",
    machine: { issuer: ISSUER, clientId: "paws-acme", scope: null },
    catalog: { ok: true, current: true, error: null },
  });
  expect(JSON.stringify(confirmed.body)).not.toContain(SECRET);
  expect(tested.body.readTest).toMatchObject({ ok: true });
  expect(tested.body.blocked).toBeNull();
  expect(s.server.tokenRequests[0]).toEqual({
    clientId: "paws-acme",
    resource: `${MCP}/mcp`,
    grant: "client_credentials",
  });

  const before = s.server.tokenRequests.length;
  expect(await s.read()).toEqual(OK);
  expect(await s.read()).toEqual(OK);
  expect(s.server.tokenRequests.length).toBe(before + 1);
  const first = s.server.seen.at(-1)!.authorization;
  expect(first).toMatch(/^Bearer mt-\d+$/);
  expect(s.server.seen.every((entry) => entry.authorization !== INSTALLER)).toBe(true);

  s.advance(10 * 60_000);
  const release = s.server.holdTokens();
  const bound = await s.registry.bind(s.planning());
  const both = Promise.all([
    bound.call("acme_search_issues", { project: "web" }),
    bound.call("acme_search_issues", { project: "web" }),
  ]);
  await waitFor(() => s.server.tokenRequests.length === before + 2);
  release();
  expect(await both).toEqual([OK, OK]);
  expect(s.server.tokenRequests.length).toBe(before + 2);
  expect(s.server.seen.at(-1)!.authorization).not.toBe(first);
});

test("a wrong issuer, foreign resource, cross-origin token endpoint, redirect or foreign audience fails closed", async () => {
  const s = await setup();
  const refresh = async () =>
    (await s.call("POST", "/acme/connection/refresh", {})).body.confirmed.catalog.error;
  await s.ready();
  expect(await s.read()).toEqual(OK);

  const cases: [() => void, string][] = [
    [() => (s.server.auth.issuer = "https://auth.other.example"), "names another issuer"],
    [() => (s.server.auth.prmIssuers = ["https://auth.other.example"]), "approved issuer"],
    [() => (s.server.auth.prmResource = "https://other.example/mcp"), "another resource"],
    [() => (s.server.auth.tokenEndpoint = "https://other.example/token"), "issuer's origin"],
    [() => (s.server.auth.redirectMetadata = true), "answered with a redirect"],
    [() => (s.server.auth.jwtAudience = "https://other.example/mcp"), "another audience"],
  ];
  for (const [breakIt, message] of cases) {
    const saved = { ...s.server.auth };
    breakIt();
    const seen = s.server.seen.length;
    expect(await refresh()).toContain(message);
    expect(await s.read()).toEqual(NO_TOOLS);
    expect(s.server.seen.length).toBe(seen);
    Object.assign(s.server.auth, saved);
  }
  expect(s.server.paths.some((path) => path.startsWith("https://other.example"))).toBe(false);
  expect(s.server.paths.some((path) => path.startsWith("https://evil.example"))).toBe(false);

  s.server.auth.jwtAudience = `${MCP}/mcp`;
  expect(await refresh()).toBeNull();
  await s.call("POST", "/acme/connection/test", {
    tool: "search_issues",
    arguments: { project: "web" },
  });
  expect(await s.read()).toEqual(OK);
});

test("a revoked client or connection, a moved origin and another workspace never reuse access", async () => {
  const s = await setup();
  const { connectionId } = await s.ready();
  expect(await s.read()).toEqual(OK);

  s.server.auth.clients.delete("paws-acme");
  s.server.revokeTokens();
  const requests = s.server.tokenRequests.length;
  expect(await s.read()).toEqual(REFUSED);
  expect(await s.read()).toEqual(REFUSED);
  expect(s.server.tokenRequests.length).toBe(requests + 1);
  const tested = await s.call("POST", "/acme/connection/test", {
    tool: "search_issues",
    arguments: { project: "web" },
  });
  expect(tested.body.readTest.detail).toBe(
    "The authorization server refused the workspace client.",
  );

  s.server.auth.clients.set("paws-acme", SECRET);
  await s.call("POST", "/acme/connection/test", {
    tool: "search_issues",
    arguments: { project: "web" },
  });
  expect(await s.read()).toEqual(OK);

  const other = await s.call(
    "PUT",
    "/acme/connection",
    { ...CONFIRM, clientSecret: undefined, connectionId },
    s.w2,
  );
  expect(other.status).toBe(404);
  const seen = s.server.seen.length;
  expect(await s.read(s.w2)).toEqual(NO_TOOLS);
  await s.ready(s.w2, { ...CONFIRM, clientId: "paws-other", clientSecret: "other" });
  expect(await s.read(s.w2)).toEqual(NO_TOOLS);
  expect(s.server.seen.length).toBe(seen);

  await s.call("PUT", "/acme", { ...SERVER, url: "https://moved.example/mcp" });
  expect((await s.call("GET", "/acme/connection")).body.blocked).toBe(
    "The server's URL changed. Confirm it again.",
  );
  expect(s.server.paths.some((path) => path.startsWith("https://moved.example/.well"))).toBe(false);
  expect(await s.read()).toEqual(NO_TOOLS);
  await s.call("PUT", "/acme", SERVER);

  const tokenRequests = s.server.tokenRequests.length;
  await s.connections.revoke({ workspaceId: s.w1, memberId: null }, connectionId, null);
  expect(await s.read()).toEqual(NO_TOOLS);
  expect(s.server.tokenRequests.length).toBe(tokenRequests);
});

test("a personal-only server is unavailable for shared chat and never falls back to the installer's header", async () => {
  const s = await setup();
  s.server.auth.grants = ["authorization_code", "refresh_token"];
  const { confirmed, connectionId } = await s.ready();
  expect(confirmed.body.confirmed.catalog).toMatchObject({ ok: false });
  expect(confirmed.body.confirmed.catalog.error).toContain(
    "supports only personal sign-in, so it is unavailable for shared chat",
  );
  expect(confirmed.body.blocked).toContain("personal sign-in");
  expect(s.server.tokenRequests).toEqual([]);
  expect(s.server.paths.some((path) => path.endsWith("/authorize"))).toBe(false);
  expect(s.server.seen).toEqual([]);

  await s.grants.grant(s.w1, {
    connectionId,
    destination: "slack_channel",
    teamId: "T0ONE",
    channelId: "C0ONE",
    operation: "acme.search_issues",
    resource: "web",
    modelProvider: "anthropic",
  });
  const channel: ToolContext = {
    workspaceId: s.w1,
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
  expect((await s.registry.bind(channel)).definitions).toEqual([]);
  expect((await s.registry.bind(s.planning())).definitions).toEqual([]);
  expect(s.server.seen).toEqual([]);
});

test("turning a switch off or changing the confirmed client stops an in-flight renewal", async () => {
  const s = await setup();
  await s.ready();
  expect(await s.read()).toEqual(OK);

  for (const change of [
    () => writeExperimentalSettings(s.home, { slackAgent: false }),
    () => writeExperimentalSettings(s.home, { mcpServers: false }),
    () =>
      writeScopedMcpServers(s.db, s.w1, (all) =>
        all.map((entry) => ({
          ...entry,
          revision: entry.revision + 1,
          machine: { ...entry.machine!, scope: "read" },
        })),
      ),
  ]) {
    s.advance(10 * 60_000);
    const requests = s.server.tokenRequests.length;
    const seen = s.server.seen.length;
    const release = s.server.holdTokens();
    const pending = s.read();
    await waitFor(() => s.server.tokenRequests.length === requests + 1);
    await change();
    release();
    expect(await pending).toEqual(REFUSED);
    expect(s.server.seen.length).toBe(seen);

    await writeExperimentalSettings(s.home, { mcpServers: true, slackAgent: true });
    await s.call("POST", "/acme/connection/test", {
      tool: "search_issues",
      arguments: { project: "web" },
    });
    expect(await s.read()).toEqual(OK);
  }
});
