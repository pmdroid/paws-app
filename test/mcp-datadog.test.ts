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
import { fakeAwsApi, newExternalId, openAwsSessions } from "../src/aws-connection";
import { ConnectionError, openConnections } from "../src/connections";
import { ulid } from "../src/core";
import {
  fakeDatadog as fakeDatadogRest,
  httpDatadogRestApi,
  openDatadogTokens,
  sessionArn,
  type FakeDatadogAccount,
} from "../src/datadog-federation";
import { DATADOG_FEDERATED, datadogToolSource, readDatadogBinding } from "../src/mcp-servers";
import { datadogFederatedSearch, handleDatadogSettingsRequest } from "../src/settings";
import { openToolGrants, type ToolContext } from "../src/tool-grants";
import { openToolRegistry } from "../src/tool-registry";
import { tempHome } from "./helpers";
import { sqlRun, tempStore } from "./pglite";
import { sectionSettings } from "./saved-settings";
import { waitFor } from "./wait-for";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const DAY = 86_400_000;
const ACCOUNT = "222233334444";
const ROLE = `arn:aws:iam::${ACCOUNT}:role/PawsCloudWatchRead`;
const REGION = "eu-west-1";
const ORG = "0f1e2d3c-4b5a-4987-8a6b-5c4d3e2f1a0b";
const OTHER_ORG = "9a8b7c6d-5e4f-4321-8a0b-1c2d3e4f5a6b";
const SERVICE_ACCOUNT = {
  id: "5d6e7f80-1a2b-4c3d-9e8f-0a1b2c3d4e5f",
  email: "paws-reader@service.example",
  serviceAccount: true,
};
type Mode = string;
const tool = (name: string, readOnlyHint?: boolean) => ({
  name,
  annotations: { readOnlyHint },
  inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
});
const monitor = (id: number, tags: string[]) => ({ id, name: `M${id}`, status: "Alert", tags });
const MONITORS = [
  { ...monitor(1, ["service:checkout", "env:prod"]), message: "secret runbook" },
  monitor(2, ["service:checkout", "env:staging"]),
  monitor(3, ["service:payments", "env:prod"]),
  monitor(4, ["service:checkout", "service:payments", "env:prod"]),
  monitor(5, []),
];
// Hosted Datadog MCP sends samples as a comma-separated `values` string inside <JSON_DATA>.
const series = (tags: string[] | string, ...values: number[]) => ({
  metric: "trace.http.request.hits",
  ...(typeof tags === "string" ? { scope: tags } : { tag_set: tags }),
  values: values.join(","),
});
const SERIES = [
  { ...series("env:prod,service:checkout"), values: "10, null,30,20" },
  series(["service:checkout", "env:staging"], 999),
  series(["service:payments", "env:prod"], 777),
  series([], 555),
  series("service:checkout,service:payments,env:prod", 444),
];

function fakeDatadog() {
  const tokens = new Map<string, { host: string; mode: Mode }>();
  const calls: Record<string, unknown>[] = [];
  const hosts: string[] = [];
  // Tests set this to hold Datadog's metric answer until they release it.
  const metricGate: { held?: Promise<void> } = {};
  const fetch = async (url: string | URL, init?: RequestInit) => {
    const request = new Request(String(url), init);
    const host = new URL(request.url).host;
    hosts.push(host);
    const known = tokens.get(request.headers.get("authorization")?.slice(7) ?? "");
    if (known === undefined || known.host !== host || known.mode === "revoked")
      return new Response("no", { status: 401 });
    if (known.mode === "forbidden") return new Response("no", { status: 403 });
    if (known.mode === "rate_limited" && (await request.clone().text()).includes("tools/call"))
      return new Response("slow down", { status: 429 });
    const server = new Server({ name: "datadog", version: "1" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        tool("search_datadog_monitors", known.mode === "unannotated" ? undefined : true),
        tool("search_datadog_logs", true),
        tool("get_datadog_metric", true),
        tool("delete_monitor"),
      ],
    }));
    server.setRequestHandler(CallToolRequestSchema, async (call) => {
      calls.push({ tool: call.params.name, ...call.params.arguments });
      if (call.params.name === "get_datadog_metric") {
        await metricGate.held;
        const { from, to } = call.params.arguments ?? {};
        const invalid = typeof from !== "string" || typeof to !== "string";
        const denied = known.mode === "no_metrics";
        const text = invalid
          ? "Invalid arguments: from and to must be strings"
          : denied
            ? "Missing permission: timeseries_query"
            : `<METADATA>queried 1 metric</METADATA>\n<JSON_DATA>\n${JSON.stringify([{ series: SERIES }])}\n</JSON_DATA>`;
        return { content: [{ type: "text", text }], isError: invalid || denied };
      }
      const text =
        known.mode === "missing_permission"
          ? "Missing permission: monitors_read"
          : known.mode === "prose"
            ? "1\tM1"
            : JSON.stringify({
                monitors: known.mode === "foreign" ? MONITORS.slice(1, 3) : MONITORS,
              });
      return {
        content: [{ type: "text", text }],
        isError: known.mode === "missing_permission",
      };
    });
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(request);
  };
  return { fetch, tokens, calls, hosts, metricGate };
}

async function setup() {
  const home = tempHome();
  const { db, close } = await tempStore();
  const settings = await useSettingsStore(home, sectionSettings(db));
  cleanups.push(close, () => {
    settings.release();
    rmSync(home, { recursive: true, force: true });
  });
  const w1 = ulid();
  let clock = Date.now();
  const now = () => clock;
  await sqlRun(
    db,
    "INSERT INTO workspace(id, linear_organization_id, name, created_at) VALUES (?, ?, 'w1', 0)",
    [w1, `org-${w1}`],
  );
  const slackOn = async () => (await readSlackAgentGate(home)).enabled;
  const secretsDir = pawsPaths(home).secretsDir;
  const connections = openConnections({ db, secretsDir, enabled: slackOn, now });
  const failing = { rotate: false };
  const shaky = {
    ...connections,
    rotate: (...args: Parameters<typeof connections.rotate>) =>
      failing.rotate
        ? Promise.reject(new ConnectionError("The connection changed.", 409))
        : connections.rotate(...args),
  };
  const datadog = fakeDatadog();
  const connection = { fetch: datadog.fetch, timeoutMs: 2_000 };
  const externalId = newExternalId();
  const aws = fakeAwsApi({ accountId: ACCOUNT, roleArn: ROLE, externalId, now });
  const rest = fakeDatadogRest({ site: "us1", identify: aws.identify, now });
  rest.state.monitors = MONITORS;
  const api = httpDatadogRestApi({ fetch: rest.fetch, now });
  const sessions = openAwsSessions({ api: aws.api, now });
  const client = { api, tokens: openDatadogTokens({ sessions, api, now }) };
  const federated = datadogFederatedSearch({ db, connections, client });
  const call = async (method: string, path = "", body?: unknown) => {
    const request = new Request(`http://127.0.0.1:8787/api/settings/datadog${path}`, {
      method,
      headers: { "content-type": "application/json", "x-paws-csrf": "c" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const response = await handleDatadogSettingsRequest(request, {
      home,
      store: db,
      csrfToken: "c",
      role: "admin",
      workspaceId: w1,
      connections: shaky,
      connection,
      federated,
      now,
      audit: async () => undefined,
    });
    const raw = await response!.text();
    return { status: response!.status, body: JSON.parse(raw), raw };
  };
  const save = (token?: string, extra = {}, host = "mcp.datadoghq.com", mode: Mode = "ok") => {
    if (token !== undefined) datadog.tokens.set(token, { host, mode });
    return call("PUT", "", {
      site: "us1",
      confirmServiceAccount: true,
      service: "Checkout",
      env: "prod",
      expiresAt: clock + 90 * DAY,
      ...(token === undefined ? {} : { accessToken: token }),
      ...extra,
    });
  };
  await writeExperimentalSettings(home, { mcpServers: true, slackAgent: true });
  const tick = (ms: number) => (clock += ms);
  const owner = { workspaceId: w1, memberId: null };
  const binding = async () => (await readDatadogBinding(db, w1))!;
  const grants = openToolGrants({ db, connections, enabled: slackOn });
  const mcpOn = () => readCustomMcpConnections(home);
  const sources = [
    datadogToolSource({ store: db, connections, connection, federated, enabled: mcpOn }),
  ];
  const registry = openToolRegistry({ grants, connections, sources, enabled: slackOn });
  const connectAws = async () => {
    const view = await connections.connect(owner, {
      provider: "aws",
      identityKind: "provider_key",
      endpoint: `https://sts.${REGION}.amazonaws.com`,
      externalInstallationId: ACCOUNT,
      secret: { accessToken: externalId, refreshToken: null, expiresAt: null },
      actorId: null,
    });
    const role = { roleArn: ROLE, accountId: ACCOUNT, region: REGION, logGroups: ["/app"] };
    await sqlRun(db, "INSERT INTO setting(key, value, updated_at) VALUES (?, ?, 0)", [
      `aws.binding:${view.id}`,
      JSON.stringify({ ...role, namespaces: [], verifiedAt: 0 }),
    ]);
    return view.id;
  };
  const federate = (awsConnectionId: string, extra = {}) =>
    call("PUT", "", {
      auth: "federation",
      site: "us1",
      confirmServiceAccount: true,
      service: "checkout",
      env: "prod",
      orgUuid: ORG,
      serviceAccount: SERVICE_ACCOUNT.id,
      awsConnectionId,
      ...extra,
    });
  const map = async (account: FakeDatadogAccount, orgUuid = ORG) => {
    const { connectionId } = await binding();
    const role = { roleArn: ROLE, accountId: ACCOUNT, region: REGION, externalId };
    rest.mappings.splice(0, Infinity, {
      orgUuid,
      account,
      arnPattern: sessionArn(role, connectionId),
    });
  };
  const fed = { rest, connectAws, federate, map };
  const s = {
    home,
    db,
    w1,
    owner,
    connections,
    failing,
    datadog,
    call,
    save,
    binding,
    tick,
    ...fed,
  };
  return { ...s, grants, registry };
}

test("Datadog setup needs both the MCP servers and Slack agent experiments", async () => {
  const s = await setup();
  for (const flags of [
    { slackAgent: false, mcpServers: false },
    { slackAgent: true, mcpServers: false },
    { slackAgent: false, mcpServers: true },
  ]) {
    await writeExperimentalSettings(s.home, flags);
    expect((await s.call("GET")).status).toBe(404);
    expect((await s.save("ddsat_switch")).status).toBe(404);
    expect((await s.call("POST", "/test", {})).status).toBe(404);
  }
  expect(s.datadog.hosts).toEqual([]);
});

test("setup refuses other sites, API and application keys, tokens without an expiry and wildcards", async () => {
  const s = await setup();
  for (const [token, extra, text] of [
    ["ddsat_x", { site: "us1-fed" }, "site must be one of"],
    ["0123456789abcdef0123456789abcdef", {}, "API key"],
    ["0123456789abcdef0123456789abcdef01234567", {}, "application key"],
    ["ddsat_x", { expiresAt: undefined }, "expiring tokens"],
    ["ddsat_x", { confirmServiceAccount: false }, "service account"],
    ["ddsat_x", { service: "*" }, "without wildcards"],
    ["ddsat_x", { service: undefined, env: undefined }, "without wildcards"],
    ["ddsat_x", { service: 123, env: ["prod"] }, "without wildcards"],
    [undefined, {}, "Save a service access token"],
  ] as const) {
    const answer = await s.save(token, extra);
    expect([answer.status, answer.body.error]).toEqual([400, expect.stringContaining(text)]);
  }
  expect(s.datadog.hosts).toEqual([]);
});

test("read tests name the wrong site, 401, 403, missing permission, rate limits and unreadable answers", async () => {
  const s = await setup();
  const us1 = "mcp.datadoghq.com";
  for (const [token, host, mode, failure] of [
    ["ddsat_eu", "mcp.datadoghq.eu", "ok", "unauthorized"],
    ["ddsat_revoked", us1, "revoked", "unauthorized"],
    ["ddsat_403", us1, "forbidden", "forbidden"],
    ["ddsat_perm", us1, "missing_permission", "forbidden"],
    ["ddsat_429", us1, "rate_limited", "rate_limited"],
    ["ddsat_prose", us1, "prose", "unchecked"],
    ["ddsat_bare", us1, "unannotated", "unavailable"],
    ["ddsat_foreign", us1, "foreign", "out_of_scope"],
  ] as const) {
    expect((await s.save(token, {}, host, mode)).status).toBe(200);
    const tested = await s.call("POST", "/test", {});
    expect(tested.body.connected.readTest).toMatchObject({ ok: false, failure });
    expect(tested.body.blocked).not.toBeNull();
  }
  const eu = await s.save("ddsat_eu", { site: "eu1" }, "mcp.datadoghq.eu");
  expect(eu.body.connected.endpoint).toBe("https://mcp.datadoghq.eu/v1/mcp");
  expect((await s.call("POST", "/test", {})).body.blocked).toBeNull();
  const refused = await s.save(undefined, { site: "us1" });
  expect(refused.body.error).toContain("created for this Datadog site");
  const kept = await s.call("GET");
  expect([kept.body.connected.site, kept.body.blocked]).toEqual(["eu1", null]);

  s.failing.rotate = true;
  expect((await s.save("ddsat_new", { site: "eu1" }, "mcp.datadoghq.eu")).status).toBe(409);
  expect((await s.call("GET")).body.blocked).toBeNull();
});

test("expiry shows rotation guidance; an expired or revoked token blocks reads until a new one passes", async () => {
  const s = await setup();
  await s.save("ddsat_short", { expiresAt: Date.now() + 10 * DAY });
  await s.call("POST", "/test", {});
  const soon = await s.call("GET");
  expect([soon.body.blocked, soon.body.guidance]).toEqual([
    null,
    expect.stringContaining("Rotate it"),
  ]);

  s.tick(11 * DAY);
  const expired = await s.call("GET");
  expect(expired.body.blocked).toContain("expired");
  expect(expired.body.guidance).toContain("Reconnect");

  await s.save("ddsat_rotated");
  expect((await s.call("GET")).body.blocked).toContain("Run a read test");
  expect((await s.call("POST", "/test", {})).body.blocked).toBeNull();

  const binding = await s.binding();
  await s.connections.revoke(s.owner, binding.connectionId, null);
  expect((await s.call("GET")).body.blocked).toContain("revoked");
  expect((await s.call("POST", "/test", {})).body.connected.readTest.failure).toBe("connection");
});

test("a saved token stays hidden; after a read test two people in the approved channel get the same scoped monitors, and another channel gets no tool", async () => {
  const s = await setup();
  await sqlRun(s.db, "INSERT INTO setting(key, value, updated_at) VALUES (?, ?, 0)", [
    `slack.channel:${s.w1}`,
    JSON.stringify({ teamId: "T1", channelId: "C1", generation: 1, revision: 1 }),
  ]);
  const saved = await s.save("ddsat_service_secret");
  expect(saved.raw).not.toContain("ddsat_service_secret");
  expect(saved.body.identity).toContain("never uses a personal token or OAuth consent");
  expect(s.datadog.hosts).toEqual([]);
  const { connectionId } = await s.binding();
  await s.grants.grant(s.w1, {
    connectionId,
    destination: "slack_channel",
    teamId: "T1",
    channelId: "C1",
    operation: "datadog.search_monitors",
    resource: "checkout@prod",
    modelProvider: "anthropic",
  });
  const asked = (slackUserId: string, channelId = "C1"): ToolContext => ({
    workspaceId: s.w1,
    actor: { kind: "slack_channel", teamId: "T1", slackUserId },
    destination: {
      kind: "slack_channel",
      teamId: "T1",
      channelId,
      external: false,
      generation: 1,
      revision: 1,
    },
    modelProvider: "anthropic",
    requestId: `req-${slackUserId}-${channelId}`,
  });
  expect((await s.registry.bind(asked("UMAYA"))).definitions).toEqual([]);
  const tested = await s.call("POST", "/test", {});
  expect(tested.raw).not.toContain("ddsat_service_secret");
  expect(tested.body.connected.readTest).toMatchObject({ ok: true, catalogOffersSearch: true });
  expect(tested.body.connected.readTest.detail).toContain("checkout@prod: 2 in scope, 3 withheld");

  const answers = [];
  for (const person of ["UMAYA", "ULEO"]) {
    const bound = await s.registry.bind(asked(person));
    expect(bound.definitions.map((entry) => entry.name)).toEqual(["datadog_search_monitors"]);
    answers.push(await bound.call("datadog_search_monitors", {}));
    const other = await bound.call("datadog_search_monitors", {
      service: "payments",
      env: "staging",
    });
    expect(other.isError).toBe(true);
  }
  expect(answers[0]).toEqual(answers[1]);
  expect(answers[0]!.text).toContain('"name":"M1"');
  expect(JSON.stringify(await s.connections.list(s.owner))).not.toContain("ddsat_service_secret");
  expect(answers[0]!.text).not.toContain("secret runbook");
  expect(answers[0]!.text).not.toContain("M2");
  expect((await s.registry.bind(asked("UMAYA", "C2"))).definitions).toEqual([]);
  expect(s.datadog.calls.filter((call) => call.tool !== "search_datadog_monitors")).toEqual([]);
  await writeExperimentalSettings(s.home, { mcpServers: false, slackAgent: true });
  expect((await s.registry.bind(asked("UMAYA"))).definitions).toEqual([]);
});

const inChannel = (workspaceId: string, slackUserId = "UMAYA"): ToolContext => ({
  workspaceId,
  actor: { kind: "slack_channel", teamId: "T1", slackUserId },
  destination: {
    kind: "slack_channel",
    teamId: "T1",
    channelId: "C1",
    external: false,
    generation: 1,
    revision: 1,
  },
  modelProvider: "anthropic",
  requestId: `req-${slackUserId}`,
});

async function approveChannel(s: Awaited<ReturnType<typeof setup>>, resource = "checkout@prod") {
  await sqlRun(s.db, "INSERT INTO setting(key, value, updated_at) VALUES (?, ?, 0)", [
    `slack.channel:${s.w1}`,
    JSON.stringify({ teamId: "T1", channelId: "C1", generation: 1, revision: 1 }),
  ]);
  await s.grants.grant(s.w1, {
    connectionId: (await s.binding()).connectionId,
    destination: "slack_channel",
    teamId: "T1",
    channelId: "C1",
    operation: "datadog.search_monitors",
    resource,
    modelProvider: "anthropic",
  });
}

const monitorReads = (s: Awaited<ReturnType<typeof setup>>) =>
  s.rest.calls.filter((call) => call.path === "/api/v1/monitor/search");

test("federated setup needs this workspace's AWS connection and stores no Datadog token", async () => {
  const s = await setup();
  const missing = await s.federate("01JNOSUCHCONNECTION0000000");
  expect([missing.status, missing.body.error]).toEqual([
    400,
    expect.stringContaining("Connect AWS"),
  ]);
  const awsId = await s.connectAws();
  for (const [extra, text] of [
    [{ accessToken: "ddsat_x" }, "stores no Datadog token"],
    [{ orgUuid: "acme" }, "orgUuid"],
    [{ serviceAccount: "someone" }, "serviceAccount"],
  ] as const) {
    const refused = await s.federate(awsId, extra);
    expect([refused.status, refused.body.error]).toEqual([400, expect.stringContaining(text)]);
  }
  const before = await s.call("GET");
  expect(before.body.federation.awsConnectionIds).toEqual([awsId]);
  expect(before.body.federation.setup).toContain("scoped service access token");
  const saved = await s.federate(awsId);
  expect(saved.status).toBe(200);
  expect(saved.body.connected).toMatchObject({
    endpoint: "https://api.datadoghq.com/api",
    federation: { orgUuid: ORG, serviceAccount: SERVICE_ACCOUNT.id, awsConnectionId: awsId },
  });
  expect(saved.body.identity).toContain("stores no Datadog secret");
  const credential = await s.connections.read(
    s.owner,
    (await s.binding()).connectionId,
    "https://api.datadoghq.com",
  );
  expect(credential).toMatchObject({ kind: "secret", accessToken: DATADOG_FEDERATED });
  expect([s.datadog.hosts, s.rest.calls]).toEqual([[], []]);
});

test("a missing mapping, another organization, a person or another service account leaves no usable read", async () => {
  const s = await setup();
  const awsId = await s.connectAws();
  await s.federate(awsId);
  await approveChannel(s);
  const OTHER_SERVICE = { ...SERVICE_ACCOUNT, id: "11111111-2222-4333-8444-555555555555" };
  const PERSON = { ...SERVICE_ACCOUNT, serviceAccount: false };
  for (const [arrange, failure] of [
    [async () => undefined, "no_mapping"],
    [() => s.map(SERVICE_ACCOUNT, OTHER_ORG), "no_mapping"],
    [() => s.map(PERSON), "personal_account"],
    [() => s.map(OTHER_SERVICE), "wrong_identity"],
    [
      async () => {
        await s.map(SERVICE_ACCOUNT);
        s.rest.state.answerOrg = OTHER_ORG;
      },
      "wrong_organization",
    ],
  ] as const) {
    await arrange();
    const tested = await s.call("POST", "/test", {});
    expect(tested.body.connected.readTest).toMatchObject({ ok: false, failure });
    if (failure === "no_mapping")
      expect(tested.body.blocked).toContain("scoped service access token");
    expect(tested.body.blocked).not.toBeNull();
    expect((await s.registry.bind(inChannel(s.w1))).definitions).toEqual([]);
  }
  expect(monitorReads(s)).toEqual([]);
  expect(s.datadog.hosts).toEqual([]);
});

test("a permitted aggregate reads REST without a stored Datadog key until AWS or Datadog is disconnected or the switch is off", async () => {
  const s = await setup();
  const awsId = await s.connectAws();
  await s.federate(awsId);
  await s.map(SERVICE_ACCOUNT);
  await approveChannel(s);
  const tested = await s.call("POST", "/test", {});
  expect(tested.body.connected.readTest).toMatchObject({ ok: true, catalogOffersSearch: false });
  expect(tested.body.connected.readTest.detail).toContain("checkout@prod: 2 in scope, 3 withheld");

  const bound = await s.registry.bind(inChannel(s.w1));
  expect(bound.definitions.map((entry) => entry.name)).toEqual(["datadog_search_monitors"]);
  const answer = await bound.call("datadog_search_monitors", {});
  expect(answer.isError).toBeUndefined();
  expect(answer.text).toContain('"name":"M1"');
  expect(answer.text).not.toContain("M2");
  expect(answer.text).not.toContain("secret runbook");
  expect(answer.text).not.toContain("DD-FED-TOKEN");
  expect(s.datadog.hosts).toEqual([]);
  expect(monitorReads(s).map((call) => [call.token, call.status])).toEqual([
    ["DD-FED-TOKEN-1", 200],
    ["DD-FED-TOKEN-1", 200],
  ]);

  await writeExperimentalSettings(s.home, { mcpServers: true, slackAgent: false });
  expect((await s.registry.bind(inChannel(s.w1))).definitions).toEqual([]);
  await writeExperimentalSettings(s.home, { mcpServers: true, slackAgent: true });

  await s.connections.disconnect(s.owner, awsId, null);
  const afterAws = await (
    await s.registry.bind(inChannel(s.w1))
  ).call("datadog_search_monitors", {});
  expect(afterAws.isError).toBe(true);
  await s.connections.disconnect(s.owner, (await s.binding()).connectionId, null);
  expect((await s.registry.bind(inChannel(s.w1))).definitions).toEqual([]);
  expect(monitorReads(s)).toHaveLength(2);
});

test("the same unauthorized resource is denied under a service token and under AWS federation", async () => {
  const s = await setup();
  await s.save("ddsat_payments", { service: "payments" });
  await approveChannel(s, "checkout@prod");
  expect((await s.call("POST", "/test", {})).body.blocked).toBeNull();
  const awsId = await s.connectAws();
  const denied = async () => {
    const bound = await s.registry.bind(inChannel(s.w1));
    const answer = await bound.call("datadog_search_monitors", {});
    expect(answer).toMatchObject({ isError: true, text: expect.stringContaining("isn't allowed") });
  };
  const mcpCalls = s.datadog.calls.length;
  await denied();
  expect(s.datadog.calls).toHaveLength(mcpCalls);

  await s.federate(awsId, { service: "payments" });
  await s.map(SERVICE_ACCOUNT);
  expect((await s.call("POST", "/test", {})).body.blocked).toBeNull();
  const restReads = monitorReads(s).length;
  await denied();
  expect(monitorReads(s)).toHaveLength(restReads);
  expect(s.datadog.calls).toHaveLength(mcpCalls);
});

test("metric summaries return only aggregates for the approved service and env, and refuse an unapproved metric", async () => {
  const s = await setup();
  await s.save("ddsat_metrics");
  await approveChannel(s);
  const { connectionId } = await s.binding();
  await s.grants.grant(s.w1, {
    connectionId,
    destination: "slack_channel",
    teamId: "T1",
    channelId: "C1",
    operation: "datadog.summarize_metric",
    resource: "checkout@prod/trace.http.request.hits",
    modelProvider: "anthropic",
  });
  expect((await s.call("POST", "/test", {})).body.blocked).toBeNull();
  const bound = await s.registry.bind(inChannel(s.w1));
  expect(bound.definitions.map((entry) => entry.name)).toEqual([
    "datadog_search_monitors",
    "datadog_summarize_metric",
  ]);
  const answer = await bound.call("datadog_summarize_metric", {
    metric: "trace.http.request.hits",
    hours: 2,
  });
  expect(JSON.parse(answer.text)).toEqual({
    service: "checkout",
    env: "prod",
    metric: "trace.http.request.hits",
    hours: 2,
    summaries: [{ points: 3, min: 10, max: 30, avg: 20, last: 20 }],
    withheld: 4,
  });
  const metricCalls = () => s.datadog.calls.filter((call) => call.tool === "get_datadog_metric");
  const [sent] = metricCalls() as [{ queries: string[]; from: string; to: string }];
  expect(sent).toMatchObject({
    queries: ["avg:trace.http.request.hits{service:checkout,env:prod} by {service,env}"],
    from: "now-2h",
    to: "now",
  });

  for (const args of [
    { metric: "system.cpu.user" },
    { metric: "trace.http.request.hits", env: "staging" },
    { metric: "trace.*{env:staging}" },
  ]) {
    const refused = await bound.call("datadog_summarize_metric", args);
    expect(refused.isError).toBe(true);
  }
  expect(metricCalls()).toHaveLength(1);

  await s.save("ddsat_no_metrics", {}, "mcp.datadoghq.com", "no_metrics");
  expect((await s.call("POST", "/test", {})).body.blocked).toBeNull();
  const unpermitted = await (
    await s.registry.bind(inChannel(s.w1))
  ).call("datadog_summarize_metric", { metric: "trace.http.request.hits" });
  expect(unpermitted).toEqual({ text: "Paws could not read that.", isError: true });
  expect(metricCalls()).toHaveLength(2);
});

test("a federated setup offers no metric summary tool", async () => {
  const s = await setup();
  await s.federate(await s.connectAws());
  await s.map(SERVICE_ACCOUNT);
  await approveChannel(s);
  await s.grants.grant(s.w1, {
    connectionId: (await s.binding()).connectionId,
    destination: "slack_channel",
    teamId: "T1",
    channelId: "C1",
    operation: "datadog.summarize_metric",
    resource: "checkout@prod/trace.http.request.hits",
    modelProvider: "anthropic",
  });
  expect((await s.call("POST", "/test", {})).body.blocked).toBeNull();
  const bound = await s.registry.bind(inChannel(s.w1));
  expect(bound.definitions.map((entry) => entry.name)).toEqual(["datadog_search_monitors"]);
});

test("a bound metric tool refuses after the admin changes the approved service", async () => {
  const s = await setup();
  await s.save("ddsat_metrics");
  await approveChannel(s);
  const { connectionId } = await s.binding();
  await s.grants.grant(s.w1, {
    connectionId,
    destination: "slack_channel",
    teamId: "T1",
    channelId: "C1",
    operation: "datadog.summarize_metric",
    resource: "checkout@prod/trace.http.request.hits",
    modelProvider: "anthropic",
  });
  expect((await s.call("POST", "/test", {})).body.blocked).toBeNull();
  const bound = await s.registry.bind(inChannel(s.w1));
  await s.save(undefined, { service: "payments" });
  expect((await s.binding()).connectionId).toBe(connectionId);
  // The new scope passes its own read test, so only the stale bound scope is wrong.
  expect((await s.call("POST", "/test", {})).body.blocked).toBeNull();
  const answer = await bound.call("datadog_summarize_metric", {
    metric: "trace.http.request.hits",
  });
  expect(answer.isError).toBe(true);
  expect(s.datadog.calls.filter((call) => call.tool === "get_datadog_metric")).toHaveLength(0);
});

async function boundMetricTool() {
  const s = await setup();
  await s.save("ddsat_metrics");
  await approveChannel(s);
  await s.grants.grant(s.w1, {
    connectionId: (await s.binding()).connectionId,
    destination: "slack_channel",
    teamId: "T1",
    channelId: "C1",
    operation: "datadog.summarize_metric",
    resource: "checkout@prod/trace.http.request.hits",
    modelProvider: "anthropic",
  });
  expect((await s.call("POST", "/test", {})).body.blocked).toBeNull();
  const bound = await s.registry.bind(inChannel(s.w1));
  const metricCalls = () => s.datadog.calls.filter((call) => call.tool === "get_datadog_metric");
  const summarize = () =>
    bound.call("datadog_summarize_metric", { metric: "trace.http.request.hits" });
  return { s, summarize, metricCalls };
}

test("a bound metric tool sends nothing after MCP servers are switched off", async () => {
  const { s, summarize, metricCalls } = await boundMetricTool();
  await writeExperimentalSettings(s.home, { mcpServers: false, slackAgent: true });
  expect((await summarize()).isError).toBe(true);
  expect(metricCalls()).toHaveLength(0);
});

test("a metric answer is withheld when the approved scope changes while Datadog answers", async () => {
  const { s, summarize, metricCalls } = await boundMetricTool();
  let release!: () => void;
  s.datadog.metricGate.held = new Promise<void>((resolve) => (release = resolve));
  const pending = summarize();
  await waitFor(() => metricCalls().length === 1);
  await s.save(undefined, { env: "staging" });
  release();
  const answer = await pending;
  expect(answer.isError).toBe(true);
  expect(answer.text).not.toContain("summaries");
});

test("the longest accepted metric name still fits a grant resource", async () => {
  const { s, metricCalls } = await boundMetricTool();
  const [service, env, metric] = ["s".repeat(60), "e".repeat(60), `m${"x".repeat(77)}`];
  const grant = s.grants.grant(s.w1, {
    connectionId: (await s.binding()).connectionId,
    destination: "slack_channel",
    teamId: "T1",
    channelId: "C1",
    operation: "datadog.summarize_metric",
    resource: `${service}@${env}/${metric}`,
    modelProvider: "anthropic",
  });
  await expect(grant).resolves.toBeDefined();
  const bound = await s.registry.bind(inChannel(s.w1));
  const tooLong = await bound.call("datadog_summarize_metric", { metric: `${metric}x` });
  expect(tooLong).toEqual({
    text: "The arguments don't match the tool's schema.",
    isError: true,
  });
  expect(metricCalls()).toHaveLength(0);
});
