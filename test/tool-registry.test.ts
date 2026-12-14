import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import type { RunAgentOptions } from "../src/acp";
import { openConnections, type ConnectionCredential } from "../src/connections";
import { ulid } from "../src/core";
import type { HelperToolHandler } from "../src/runner-helpers";
import type { HostToolDefinitions } from "../src/runner-protocol";
import { openToolGrants, type ToolContext } from "../src/tool-grants";
import {
  openToolRegistry,
  type BoundTools,
  type RegistryTool,
  type ToolSource,
} from "../src/tool-registry";
import { tempHome } from "./helpers";
import { sqlRun, tempStore } from "./pglite";
import { waitFor } from "./wait-for";

const SECRET = "sk-SENTINEL-tool-registry";
const ISSUE = "PAWS-1";
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

function fakeSentry(origin = "https://sentry.example") {
  const calls: { args: Record<string, unknown>; credential: ConnectionCredential }[] = [];
  const held: { resolve: () => void; signal: AbortSignal }[] = [];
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
    resource: (args) => (typeof args.issue === "string" ? args.issue : null),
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
  const source: ToolSource = { id: "sentry-native", tools: () => [tool] };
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
  const grant = (
    destination: "slack_channel" | "planning",
    resource = ISSUE,
    operation = "sentry.get_issue",
    connectionId = shared.id,
  ) =>
    grants.grant(w1, {
      connectionId,
      destination,
      ...(destination === "slack_channel" ? { teamId: "T0ONE", channelId: "C0ONE" } : {}),
      operation,
      resource,
      modelProvider: destination === "slack_channel" ? "anthropic" : "runner",
    });
  const fixture = { w1, approve, flag, connections, grants, shared, sentry };
  return { ...fixture, registry, slack, planning, grant };
}

function bridges(bound: { slack: BoundTools; runner: BoundTools }) {
  const slack = {
    definitions: bound.slack.definitions as HostToolDefinitions,
    call: ((name, args) => bound.slack.call(name, args)) as HelperToolHandler,
  };
  const runner: NonNullable<RunAgentOptions["hostTools"]> = bound.runner;
  const helper: HelperToolHandler = (name, args) => bound.runner.call(name, args);
  return { slack, runner, helper };
}

test("the same fake provider answers through Slack and a runner with filtered fields only", async () => {
  const w = await world();
  await w.grant("slack_channel");
  await w.grant("planning");
  const via = bridges({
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
      { issue: ISSUE, url: "http://internal/" },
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
  expect(await slack.call("sentry_get_issue", { issue: ISSUE })).toMatchObject({ isError: true });
  expect((await w.registry().bind(w.slack())).definitions).toEqual([]);
  expect(w.sentry.calls).toHaveLength(0);
  w.flag.on = true;
  expect(await slack.call("sentry_get_issue", { issue: ISSUE })).not.toHaveProperty("isError");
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
  const longer = await registry.bind(w.slack("SLONG"));
  const long = await longer.call("sentry_get_issue", { issue: ISSUE });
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

test("a call cancelled mid-flight returns no result", async () => {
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
});

test("an approved tool appears once when a native integration and a connection both describe it", async () => {
  const other = fakeSentry("https://mcp.sentry.example");
  const room = { ...other.tool, resource: (args: Record<string, unknown>) => `${args.issue}-x` };
  const w = await world({
    sources: (sentry) => [sentry.source, { id: "mcp", tools: () => [room] }],
  });
  await w.grant("slack_channel");
  const bound = await w.registry().bind(w.slack());
  expect(bound.definitions.map((tool) => tool.name)).toEqual(["sentry_get_issue"]);
  expect((await bound.call("sentry_get_issue", { issue: ISSUE })).isError).toBeUndefined();
  expect([w.sentry.calls.length, other.calls.length]).toEqual([1, 0]);

  const owner = { workspaceId: w.w1, memberId: null };
  await w.connections.disconnect(owner, w.shared.id, null);
  const viaMcp = await w.connections.connect(owner, {
    provider: "sentry",
    identityKind: "provider_key",
    endpoint: "https://mcp.sentry.example/mcp",
    secret: { accessToken: SECRET, refreshToken: null, expiresAt: null },
    actorId: null,
  });
  await w.grant("slack_channel", ISSUE, "sentry.get_issue", viaMcp.id);
  const mcpBound = await w.registry().bind(w.slack("SMCP"));
  expect(mcpBound.definitions).toHaveLength(1);
  expect(await mcpBound.call("sentry_get_issue", { issue: ISSUE })).toEqual({
    text: "No approved tool serves this connection.",
    isError: true,
  });
  expect([w.sentry.calls.length, other.calls.length]).toEqual([1, 0]);
});

test("a failed read is not replayed, and a token in an allowed field is redacted even when escaped", async () => {
  const w = await world();
  await w.grant("planning");
  const bound = await w.registry().bind(w.planning);
  const invoke = w.sentry.tool.invoke;
  w.sentry.tool.invoke = async () => {
    throw new Error("flaky");
  };
  const failed = await bound.call("sentry_get_issue", { issue: ISSUE }, { callId: "r" });
  expect(failed).toEqual({ text: "Paws could not read that.", isError: true });
  w.sentry.tool.invoke = invoke;
  expect((await bound.call("sentry_get_issue", { issue: ISSUE }, { callId: "r" })).isError).toBe(
    undefined,
  );

  const quoted = 'sk-"quoted\\token';
  const secret = { accessToken: quoted, refreshToken: null, expiresAt: null };
  const owner = { workspaceId: w.w1, memberId: null };
  await w.connections.rotate(owner, w.shared.id, w.shared.revision, secret, null);
  const answer = await bound.call("sentry_get_issue", { issue: ISSUE });
  expect(answer.text).toContain("[redacted]");
  expect(answer.text).not.toContain(JSON.stringify(quoted).slice(1, -1));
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
    await w.grant("slack_channel", ISSUE, operation);
  await w.grant("slack_channel");
  const bound = await w.registry().bind(w.slack());
  expect(bound.definitions.map((tool) => tool.name)).toEqual(["sentry_get_issue"]);
  const taken = await w.registry().bind(w.slack(), { taken: ["sentry_get_issue"] });
  expect(taken.definitions).toEqual([]);
});

test("a schema with a root $id binds on every request, not only the first", async () => {
  const w = await world({
    sources: (sentry) => [
      {
        id: "sentry-native",
        tools: () => [
          { ...sentry.tool, inputSchema: { ...sentry.tool.inputSchema, $id: "issue" } },
        ],
      },
    ],
  });
  await w.grant("planning");
  const registry = w.registry();
  for (const _ of [1, 2])
    expect((await registry.bind(w.planning)).definitions.map((tool) => tool.name)).toEqual([
      "sentry_get_issue",
    ]);
});
