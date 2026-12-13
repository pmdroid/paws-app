import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { McpServer as FakeMcpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type { RunAgentOptions } from "../src/acp";
import { openConnections, type ConnectionCredential } from "../src/connections";
import { ulid } from "../src/core";
import type { McpServer } from "../src/mcp-servers";
import type { HelperToolHandler } from "../src/runner-helpers";
import { slackConnectionTools } from "../src/slack";
import { openToolGrants, type ToolContext } from "../src/tool-grants";
import {
  argumentResource,
  mcpToolSource,
  openToolRegistry,
  type BoundTools,
  type RegistryTool,
  type ToolSource,
} from "../src/tool-registry";
import { tempHome } from "./helpers";
import { sqlRun, tempStore } from "./pglite";
import { waitFor } from "./wait-for";

const SECRET = "sk-SENTINEL-tool-registry";
const MCP_SECRET = "mcp-SENTINEL-tool-registry";
const ISSUE = "PAWS-1";
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

type Held = { resolve: () => void; signal: AbortSignal };

function fakeSentry(origin = "https://sentry.example") {
  const calls: { args: Record<string, unknown>; credential: ConnectionCredential }[] = [];
  const held: Held[] = [];
  const state = { hold: false, body: "short", inFlight: 0, most: 0 };
  const tool: RegistryTool = {
    operation: "sentry.get_issue",
    description: "Reads one Sentry issue.",
    inputSchema: {
      type: "object",
      properties: { issue: { type: "string" } },
      required: ["issue"],
      additionalProperties: false,
    },
    resource: argumentResource("issue"),
    origin,
    fields: ["id", "title", "body", "events"],
    async invoke({ args, credential, signal }) {
      calls.push({ args, credential });
      state.inFlight++;
      state.most = Math.max(state.most, state.inFlight);
      try {
        if (state.hold) await new Promise<void>((resolve) => held.push({ resolve, signal }));
        const token = credential.kind === "secret" ? credential.accessToken : "";
        return {
          id: args.issue,
          title: `Checkout timeouts (${token})`,
          body: state.body,
          reporterEmail: "maya@acme.test",
          authorization: `Bearer ${token}`,
          events: [{ id: "e1", title: "timeout", raw: { headers: { cookie: "s=1" } } }],
        };
      } finally {
        state.inFlight--;
      }
    },
  };
  const source: ToolSource = { id: "sentry-native", kind: "native", tools: () => [tool] };
  return { calls, held, state, tool, source };
}

async function world(
  options: { sources?: (sentry: ReturnType<typeof fakeSentry>) => ToolSource[] } = {},
) {
  const { db, close } = await tempStore();
  cleanup.push(close);
  const at = Date.now();
  const [w1, maya] = [ulid(), ulid()];
  await db.run(function* (q) {
    yield* q.exec(
      q.orm
        .insert(q.t.workspace)
        .values({ id: w1, linearOrganizationId: `org-${w1}`, name: "Acme", createdAt: at }),
    );
    yield* q.exec(
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: maya, linearUserId: `lin-${maya}`, name: "Maya", email: "m@acme.test" }),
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
  const approve = (binding: Record<string, unknown>) =>
    sqlRun(
      db,
      "INSERT INTO setting(key, value, updated_at) VALUES (?, ?, 0) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      [`slack.channel:${w1}`, JSON.stringify(binding)],
    );
  await approve({ teamId: "T0ONE", channelId: "C0ONE", generation: 1, revision: 2 });
  const flag = { on: true };
  const enabled = async () => flag.on;
  const connections = openConnections({ db, secretsDir: join(tempHome(), "secrets"), enabled });
  const grants = openToolGrants({ db, connections, enabled });
  const shared = await connections.connect(
    { workspaceId: w1, memberId: null },
    {
      provider: "sentry",
      identityKind: "provider_key",
      endpoint: "https://sentry.example/api",
      secret: { accessToken: SECRET, refreshToken: null, expiresAt: null },
      actorId: null,
    },
  );
  const sentry = fakeSentry();
  const registry = (limits?: Parameters<typeof openToolRegistry>[0]["limits"]) =>
    openToolRegistry({
      grants,
      connections,
      enabled,
      sources: options.sources?.(sentry) ?? [sentry.source],
      ...(limits ? { limits } : {}),
    });
  const slack = (user = "SMAYA"): ToolContext => ({
    workspaceId: w1,
    actor: { kind: "slack_channel", teamId: "T0ONE", slackUserId: user },
    destination: {
      kind: "slack_channel",
      teamId: "T0ONE",
      channelId: "C0ONE",
      external: false,
      generation: 1,
      revision: 2,
    },
    modelProvider: "anthropic",
    requestId: `req-${user}`,
  });
  const planning: ToolContext = {
    workspaceId: w1,
    actor: { kind: "member", memberId: maya },
    destination: { kind: "planning" },
    modelProvider: "runner",
    requestId: "req-plan",
  };
  const grant = (destination: "slack_channel" | "planning", resource = ISSUE) =>
    grants.grant(w1, {
      connectionId: shared.id,
      destination,
      ...(destination === "slack_channel" ? { teamId: "T0ONE", channelId: "C0ONE" } : {}),
      operation: "sentry.get_issue",
      resource,
      modelProvider: destination === "slack_channel" ? "anthropic" : "runner",
    });
  return {
    db,
    w1,
    approve,
    flag,
    connections,
    grants,
    shared,
    sentry,
    registry,
    slack,
    planning,
    grant,
  };
}

type World = Awaited<ReturnType<typeof world>>;

async function bridges(w: World, bound: { slack: BoundTools; runner: BoundTools }) {
  const provider = slackConnectionTools(async () => bound.slack);
  const slack = await provider({
    workspaceId: w.w1,
    member: { userId: "u", linkId: "l" },
    slackUserId: "SMAYA",
    mentionTs: "1.1",
    thread: { teamId: "T0ONE", channelId: "C0ONE", threadTs: "1.0", installGeneration: 1 },
    requestId: "slack-req",
    direct: false,
  });
  const runner: NonNullable<RunAgentOptions["hostTools"]> = bound.runner;
  const helper: HelperToolHandler = (name, args) => bound.runner.call(name, args);
  return { slack: slack!, runner, helper };
}

test("the same fake provider answers through Slack and a runner with filtered fields only", async () => {
  const w = await world();
  await w.grant("slack_channel");
  await w.grant("planning");
  const via = await bridges(w, {
    slack: await w.registry().bind(w.slack()),
    runner: await w.registry().bind(w.planning),
  });
  expect(via.slack.definitions.map((tool) => tool.name)).toEqual(["sentry_get_issue"]);
  expect(via.runner.definitions.map((tool) => tool.name)).toEqual(["sentry_get_issue"]);
  expect(via.slack.definitions[0]!.description).toContain(`Approved resources: ${ISSUE}.`);

  const fromSlack = await via.slack.call("sentry_get_issue", { issue: ISSUE });
  const fromRunner = await via.helper("sentry_get_issue", { issue: ISSUE });
  expect(fromSlack).toEqual(fromRunner);
  expect(fromSlack.isError).toBeUndefined();
  expect(JSON.parse(fromSlack.text)).toEqual({
    id: ISSUE,
    title: "Checkout timeouts ([redacted])",
    body: "short",
    events: [{ id: "e1", title: "timeout" }],
  });
  for (const answer of [fromSlack, fromRunner]) {
    expect(answer.text).not.toContain(SECRET);
    expect(answer.text).not.toContain("maya@acme.test");
    expect(answer.text).not.toContain("cookie");
  }
  expect(w.sentry.calls).toHaveLength(2);
  expect(w.sentry.calls.every((call) => call.credential.kind === "secret")).toBe(true);
});

test("unsupported names, malformed arguments, cancelled calls and authorization changes never reach the provider", async () => {
  const w = await world();
  await w.grant("slack_channel");
  const planningGrant = await w.grant("planning");
  const slack = await w.registry().bind(w.slack());
  const runner = await w.registry().bind(w.planning);
  for (const bound of [slack, runner]) {
    for (const name of ["sentry_delete_issue", "ask_team", "shell", "", "x".repeat(500)])
      expect(await bound.call(name, { issue: ISSUE })).toMatchObject({ isError: true });
    for (const args of [
      {},
      { issue: 1 },
      { issue: ISSUE, extra: true },
      { issue: "x".repeat(20_000) },
      "not an object" as never,
      null as never,
    ])
      expect(await bound.call("sentry_get_issue", args)).toMatchObject({ isError: true });
    expect(await bound.call("sentry_get_issue", { issue: "OTHER-1" })).toEqual({
      text: "Paws isn't allowed to read that here.",
      isError: true,
    });
    const cancelled = new AbortController();
    cancelled.abort();
    expect(
      await bound.call("sentry_get_issue", { issue: ISSUE }, { signal: cancelled.signal }),
    ).toEqual({ text: "The request was cancelled.", isError: true });
  }
  expect(w.sentry.calls).toHaveLength(0);

  await w.approve({ teamId: "T0ONE", channelId: "C0ONE", generation: 1, revision: 3 });
  expect(await slack.call("sentry_get_issue", { issue: ISSUE })).toMatchObject({ isError: true });
  await w.grants.revoke(w.w1, planningGrant.id);
  expect(await runner.call("sentry_get_issue", { issue: ISSUE })).toMatchObject({ isError: true });
  expect(w.sentry.calls).toHaveLength(0);

  await w.approve({ teamId: "T0ONE", channelId: "C0ONE", generation: 1, revision: 2 });
  w.flag.on = false;
  expect(await slack.call("sentry_get_issue", { issue: ISSUE }, { callId: "off" })).toMatchObject({
    isError: true,
  });
  expect(w.sentry.calls).toHaveLength(0);
  w.flag.on = true;
  expect(
    await slack.call("sentry_get_issue", { issue: ISSUE }, { callId: "on" }),
  ).not.toHaveProperty("isError");
  expect(w.sentry.calls).toHaveLength(1);
});

test("with the switch off or nothing granted, no tool is offered and Slack keeps its tools", async () => {
  const w = await world();
  expect((await w.registry().bind(w.slack())).definitions).toEqual([]);
  await w.grant("slack_channel");
  w.flag.on = false;
  expect((await w.registry().bind(w.slack())).definitions).toEqual([]);
  const provider = slackConnectionTools(() => w.registry().bind(w.slack()));
  expect(
    await provider({
      workspaceId: w.w1,
      member: { userId: "u", linkId: "l" },
      slackUserId: "SMAYA",
      mentionTs: "1.1",
      thread: { teamId: "T0ONE", channelId: "C0ONE", threadTs: "1.0", installGeneration: 1 },
      requestId: "r",
      direct: false,
    }),
  ).toBeNull();
  w.flag.on = true;
  const dm = { ...w.slack(), destination: { kind: "slack_dm" as const } };
  expect((await w.registry().bind(dm)).definitions).toEqual([]);
});

test("budgets, truncation, concurrency and retry deduplication hold per request", async () => {
  const w = await world();
  await w.grant("slack_channel");
  await w.grant("slack_channel", "PAWS-2");
  await w.grant("slack_channel", "PAWS-3");
  const registry = w.registry({ slack_channel: { calls: 3, concurrency: 1, answerBytes: 256 } });

  const bound = await registry.bind(w.slack());
  const first = await bound.call("sentry_get_issue", { issue: ISSUE }, { callId: "c1" });
  expect(await bound.call("sentry_get_issue", { issue: ISSUE }, { callId: "c1" })).toEqual(first);
  expect(await bound.call("sentry_get_issue", { issue: ISSUE })).toEqual(first);
  expect(w.sentry.calls).toHaveLength(2);
  await bound.call("sentry_get_issue", { issue: "PAWS-2" });
  expect(await bound.call("sentry_get_issue", { issue: "PAWS-3" })).toEqual({
    text: "This request has used all its tool calls.",
    isError: true,
  });
  expect(w.sentry.calls).toHaveLength(3);

  w.sentry.state.body = "é".repeat(2_000);
  const long = await (
    await registry.bind(w.slack("SLONG"))
  ).call("sentry_get_issue", {
    issue: ISSUE,
  });
  expect(Buffer.byteLength(long.text)).toBeLessThanOrEqual(256);
  expect(long.text.endsWith("\n[truncated]")).toBe(true);
  expect(long.text).not.toContain("�");

  w.sentry.state.body = "short";
  w.sentry.state.hold = true;
  const busy = await registry.bind(w.slack("SBUSY"));
  const pending = [ISSUE, "PAWS-2"].map((issue) => busy.call("sentry_get_issue", { issue }));
  await waitFor(() => w.sentry.held.length === 1, { what: "first held call" });
  expect(w.sentry.state.most).toBe(1);
  w.sentry.held.shift()!.resolve();
  await waitFor(() => w.sentry.held.length === 1, { what: "second held call" });
  w.sentry.held.shift()!.resolve();
  for (const answer of await Promise.all(pending)) expect(answer.isError).toBeUndefined();
  expect(w.sentry.state.most).toBe(1);
});

test("two actors with identical arguments get separate calls, budgets and dependencies", async () => {
  const w = await world();
  await w.grant("slack_channel");
  const registry = w.registry({ slack_channel: { calls: 1 } });
  const maya = await registry.bind(w.slack("SMAYA"));
  const leo = await registry.bind(w.slack("SLEO"));
  const args = { issue: ISSUE };
  const [a, b] = await Promise.all([
    maya.call("sentry_get_issue", args, { callId: "same" }),
    leo.call("sentry_get_issue", args, { callId: "same" }),
  ]);
  expect(a).toEqual(b);
  expect(w.sentry.calls).toHaveLength(2);
  expect(await maya.call("sentry_get_issue", { issue: "PAWS-9" })).toMatchObject({ isError: true });
  const expected = {
    connectionId: w.shared.id,
    operation: "sentry.get_issue",
    resource: ISSUE,
    provider: "sentry",
    audience: "slack_channel:T0ONE/C0ONE",
  };
  expect(maya.dependencies()).toEqual([expect.objectContaining(expected)]);
  expect(leo.dependencies()).toEqual([expect.objectContaining(expected)]);
  expect(await w.grants.recheck(w.slack("SMAYA"), maya.dependencies(), "publication")).toBe(true);
});

test("a call cancelled mid-flight returns no result and a retry runs again", async () => {
  const w = await world();
  await w.grant("planning");
  const stop = new AbortController();
  const bound = await w.registry().bind(w.planning, { signal: stop.signal });
  w.sentry.state.hold = true;
  const pending = bound.call("sentry_get_issue", { issue: ISSUE }, { callId: "a" });
  await waitFor(() => w.sentry.held.length === 1, { what: "held call" });
  stop.abort();
  expect(await pending).toEqual({ text: "The request was cancelled.", isError: true });
  expect(w.sentry.held[0]!.signal.aborted).toBe(true);
  expect(bound.dependencies()).toEqual([]);

  const fresh = new AbortController();
  w.sentry.state.hold = false;
  const again = await w.registry().bind(w.planning, { signal: fresh.signal });
  expect((await again.call("sentry_get_issue", { issue: ISSUE }, { callId: "a" })).isError).toBe(
    undefined,
  );
});

const mcpServer = (url: string): McpServer => ({
  id: "sentry",
  name: "Sentry MCP",
  url,
  headerNames: [],
  allowedTools: ["get_issue"],
  readOnlyTools: [],
  slackChannel: true,
  enabled: true,
  catalog: {
    fetchedAt: 1,
    tools: [
      {
        name: "get_issue",
        description: "Sentry issue over MCP.",
        inputSchema: {
          type: "object",
          properties: { issue: { type: "string" } },
          required: ["issue"],
        },
        readOnlyHint: true,
      },
      {
        name: "delete_issue",
        description: "",
        inputSchema: { type: "object" },
        destructiveHint: true,
      },
    ],
  },
});

function fakeMcp(seen: string[]) {
  return async (url: string | URL, init?: RequestInit) => {
    const request = new Request(String(url), init);
    if (request.headers.get("authorization") !== `Bearer ${MCP_SECRET}`)
      return new Response("unauthorized", { status: 401 });
    const server = new FakeMcpServer({ name: "fake", version: "1" });
    server.registerTool(
      "get_issue",
      { inputSchema: { issue: z.string() }, annotations: { readOnlyHint: true } },
      async ({ issue }) => {
        seen.push(issue);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ id: issue, title: "over MCP", token: MCP_SECRET }),
            },
          ],
        };
      },
    );
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(request);
  };
}

test("an approved tool appears once when a native integration and an MCP connection both describe it", async () => {
  const seen: string[] = [];
  const mcpSource = (url: string) =>
    mcpToolSource({
      id: "sentry-mcp",
      server: mcpServer(url),
      tools: [
        {
          tool: "get_issue",
          operation: "sentry.get_issue",
          resourceArgument: "issue",
          fields: ["id", "title"],
        },
        {
          tool: "delete_issue",
          operation: "sentry.delete_issue",
          resourceArgument: "issue",
          fields: [],
        },
      ],
      connection: { fetch: fakeMcp(seen), timeoutMs: 2_000 },
    });
  const w = await world({
    sources: (sentry) => [sentry.source, mcpSource("https://mcp.sentry.example/mcp")],
  });
  await w.grant("slack_channel");
  const bound = await w.registry().bind(w.slack());
  expect(bound.definitions.map((tool) => tool.name)).toEqual(["sentry_get_issue"]);
  expect((await bound.call("sentry_get_issue", { issue: ISSUE })).isError).toBeUndefined();
  expect(w.sentry.calls).toHaveLength(1);
  expect(seen).toEqual([]);

  const viaMcp = await world({
    sources: (sentry) => [sentry.source, mcpSource("https://mcp.sentry.example/mcp")],
  });
  const owner = { workspaceId: viaMcp.w1, memberId: null };
  await viaMcp.connections.disconnect(owner, viaMcp.shared.id, null);
  const mcpConnection = await viaMcp.connections.connect(owner, {
    provider: "sentry",
    identityKind: "provider_key",
    endpoint: "https://mcp.sentry.example/mcp",
    secret: { accessToken: MCP_SECRET, refreshToken: null, expiresAt: null },
    actorId: null,
  });
  await viaMcp.grants.grant(viaMcp.w1, {
    connectionId: mcpConnection.id,
    destination: "slack_channel",
    teamId: "T0ONE",
    channelId: "C0ONE",
    operation: "sentry.get_issue",
    resource: ISSUE,
    modelProvider: "anthropic",
  });
  const mcpBound = await viaMcp.registry().bind(viaMcp.slack());
  expect(mcpBound.definitions.map((tool) => tool.name)).toEqual(["sentry_get_issue"]);
  const answer = await mcpBound.call("sentry_get_issue", { issue: ISSUE });
  expect(JSON.parse(answer.text)).toEqual({ id: ISSUE, title: "over MCP" });
  expect(answer.text).not.toContain(MCP_SECRET);
  expect(seen).toEqual([ISSUE]);
  expect(viaMcp.sentry.calls).toHaveLength(0);
});

test("tools that are shells, raw network, writes or name collisions are never offered", async () => {
  const sentryLike = (over: Partial<RegistryTool>): RegistryTool => ({
    ...fakeSentry().tool,
    ...over,
  });
  const w = await world({
    sources: (sentry) => [
      {
        id: "bad",
        kind: "native",
        tools: () => [
          sentryLike({ operation: "shell.get_output" }),
          sentryLike({ operation: "http.get_page" }),
          sentryLike({ operation: "sentry.delete_issue" }),
          sentryLike({
            operation: "sentry.get_event",
            inputSchema: { type: "object", properties: { url: { type: "string" } } },
          }),
          sentryLike({ operation: "sentry.list_issues", origin: "http://sentry.example" }),
        ],
      },
      sentry.source,
    ],
  });
  for (const operation of ["sentry.get_event", "sentry.list_issues"])
    await w.grants.grant(w.w1, {
      connectionId: w.shared.id,
      destination: "slack_channel",
      teamId: "T0ONE",
      channelId: "C0ONE",
      operation,
      resource: ISSUE,
      modelProvider: "anthropic",
    });
  await w.grant("slack_channel");
  const bound = await w.registry().bind(w.slack());
  expect(bound.definitions.map((tool) => tool.name)).toEqual(["sentry_get_issue"]);
  const taken = await w.registry().bind(w.slack(), { taken: ["sentry_get_issue"] });
  expect(taken.definitions).toEqual([]);
});
