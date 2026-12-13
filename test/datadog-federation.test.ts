import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { fakeAwsApi, newExternalId, signCallerIdentity } from "../src/aws-connection";
import { useSettingsStore, writeExperimentalSettings } from "../src/config";
import { openConnections } from "../src/connections";
import { consumeWorkspaceBootstrap, putWorkspaceUser, updateSetting, type Db } from "../src/db";
import {
  DatadogFederationError,
  NO_FEDERATION_FALLBACK,
  SEARCH_MONITORS,
  checkFederation,
  fakeDatadog,
  openDatadogFederation,
  sessionArn,
  type DatadogFederationStatus,
  type FakeDatadogAccount,
} from "../src/datadog-federation";
import { openToolGrants, type ToolContext } from "../src/tool-grants";
import { openToolRegistry, type ToolSource } from "../src/tool-registry";
import { handleDatadogFederationSettingsRequest } from "../src/settings";
import { issueWorkspaceBootstrap, workspaceTokenHash } from "../src/workspace";
import { tempHome } from "./helpers";
import { sqlRows, tempStore } from "./pglite";
import { sectionSettings } from "./saved-settings";

const ACCOUNT = "222233334444";
const ROLE = `arn:aws:iam::${ACCOUNT}:role/PawsDatadog`;
const OTHER_ROLE = `arn:aws:iam::${ACCOUNT}:role/SomethingElse`;
const REGION = "eu-west-1";
const ORG = "0f1e2d3c-4b5a-4987-8a6b-5c4d3e2f1a0b";
const OTHER_ORG = "9a8b7c6d-5e4f-4321-8a0b-1c2d3e4f5a6b";
const SERVICE_ACCOUNT: FakeDatadogAccount = {
  id: "5d6e7f80-1a2b-4c3d-9e8f-0a1b2c3d4e5f",
  email: "paws-reader@service.example",
  serviceAccount: true,
};
const OTHER_SERVICE_ACCOUNT: FakeDatadogAccount = {
  id: "11111111-2222-4333-8444-555555555555",
  email: "billing-bot@service.example",
  serviceAccount: true,
};
const PERSON: FakeDatadogAccount = {
  id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  email: "maya@acme.example",
  serviceAccount: false,
};
const MCP_ORIGIN = "https://mcp.datadoghq.eu";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

async function workspace(db: Db, id: string, at: number) {
  const admin = `admin-${id}`;
  await putWorkspaceUser(db, {
    id: admin,
    linearUserId: admin,
    name: admin,
    email: `${admin}@x.invalid`,
  });
  const tokenHash = workspaceTokenHash(await issueWorkspaceBootstrap(db, `ORG-${id}`, at));
  await consumeWorkspaceBootstrap(db, {
    id,
    organizationId: `ORG-${id}`,
    name: id,
    userId: admin,
    tokenHash,
    now: at,
  });
}

async function world() {
  const home = tempHome();
  const { db, close } = await tempStore();
  cleanup.push(close, () => rmSync(home, { recursive: true, force: true }));
  const clock = { at: Date.UTC(2026, 11, 13, 1, 0) };
  const now = () => clock.at;
  const flag = { on: true };
  const enabled = async () => flag.on;
  await workspace(db, "W1", clock.at);
  const externalId = newExternalId();
  const aws = fakeAwsApi({ accountId: ACCOUNT, roleArn: ROLE, externalId, now });
  const datadog = fakeDatadog({ site: "eu1", identify: aws.identify, now });
  datadog.monitors.push(
    {
      id: 1,
      name: "Checkout p95",
      status: "Alert",
      type: "metric alert",
      priority: 2,
      tags: ["service:checkout", "env:prod"],
      query: "secret query",
    },
    {
      id: 2,
      name: "Checkout errors",
      status: "OK",
      type: "metric alert",
      priority: 3,
      tags: ["service:checkout", "env:prod", "team:pay"],
    },
    {
      id: 3,
      name: "Payroll export",
      status: "Alert",
      type: "log alert",
      tags: ["service:payroll", "env:prod"],
    },
    {
      id: 4,
      name: "Checkout staging",
      status: "OK",
      type: "metric alert",
      tags: ["service:checkout", "env:staging"],
    },
  );
  const connections = openConnections({ db, secretsDir: join(home, "secrets"), enabled, now });
  const federation = openDatadogFederation({
    db,
    connections,
    aws: aws.api,
    enabled,
    fetch: datadog.fetch,
    now,
  });
  const grants = openToolGrants({ db, connections, enabled, now });
  const tokenReads: string[] = [];
  const tokenScope = { resource: "checkout@prod" };
  const tokenSource: ToolSource = {
    id: "datadog-token",
    tools: () => [
      {
        operation: SEARCH_MONITORS,
        description: "Search Datadog monitors with a scoped service access token.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        resource: () => tokenScope.resource,
        origin: MCP_ORIGIN,
        fields: ["monitors"],
        async invoke({ resource }) {
          tokenReads.push(resource);
          return { monitors: [] };
        },
      },
    ],
  };
  const registryOf = (sources: ToolSource[]) =>
    openToolRegistry({ grants, connections, enabled, sources });
  const registry = registryOf([federation.source()]);
  await updateSetting(db, "slack.channel:W1", () =>
    JSON.stringify({ teamId: "T0ONE", channelId: "C0ONE", generation: 1, revision: 1 }),
  );
  const channel: ToolContext = {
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
    modelProvider: "anthropic",
    requestId: "req-1",
  };
  const grant = (connectionId: string, resource: string) =>
    grants.grant("W1", {
      connectionId,
      destination: "slack_channel",
      teamId: "T0ONE",
      channelId: "C0ONE",
      operation: SEARCH_MONITORS,
      resource,
      modelProvider: "anthropic",
    });
  const setup = {
    site: "eu1",
    orgUuid: ORG,
    serviceAccount: SERVICE_ACCOUNT.id,
    confirmServiceAccount: true,
    service: "checkout",
    env: "prod",
    roleArn: ROLE,
    accountId: ACCOUNT,
    region: REGION,
    externalId,
  };
  async function connect(input: Record<string, unknown> = {}) {
    const status = await federation.save("W1", { ...setup, ...input }, "admin-W1");
    return status.connected!;
  }
  const map = (account: FakeDatadogAccount, connectionId: string, orgUuid = ORG, role = ROLE) =>
    datadog.mappings.push({
      orgUuid,
      account,
      arnPattern: sessionArn(
        { roleArn: role, accountId: ACCOUNT, region: REGION, externalId },
        connectionId,
      ),
    });
  const requests = () => datadog.calls.filter((call) => call.path !== "/api/v2/delegated-token");
  return {
    home,
    db,
    clock,
    flag,
    aws,
    datadog,
    connections,
    federation,
    grants,
    registry,
    registryOf,
    channel,
    grant,
    connect,
    map,
    requests,
    tokenReads,
    tokenScope,
    tokenSource,
    setup,
  };
}

const searchName = SEARCH_MONITORS.replace(".", "_");

test("setup refuses Government sites with the token fallback, and checks org, identity, tags and role", () => {
  const base = {
    site: "eu1",
    orgUuid: ORG,
    serviceAccount: SERVICE_ACCOUNT.email,
    confirmServiceAccount: true,
    service: "checkout",
    env: "prod",
    roleArn: ROLE,
    accountId: ACCOUNT,
    region: REGION,
    externalId: newExternalId(),
  };
  expect(checkFederation(base).serviceAccount).toBe(SERVICE_ACCOUNT.email);
  expect(() => checkFederation({ ...base, site: "us1-fed" })).toThrow(NO_FEDERATION_FALLBACK);
  for (const bad of [
    { site: "eu9" },
    { orgUuid: "acme" },
    { serviceAccount: "someone" },
    { confirmServiceAccount: false },
    { service: "check*" },
    { env: "" },
    { accountId: "999988887777" },
    { externalId: "chosen-by-customer" },
  ])
    expect(() => checkFederation({ ...base, ...bad })).toThrow(DatadogFederationError);
});

test("the forwarded STS proof is bound to its signature, session token and organization header", () => {
  const clock = Date.UTC(2026, 11, 13, 1, 0);
  const externalId = newExternalId();
  const aws = fakeAwsApi({ accountId: ACCOUNT, roleArn: ROLE, externalId, now: () => clock });
  return aws.api
    .assumeRole({
      region: REGION,
      roleArn: ROLE,
      externalId,
      sessionName: "paws-c1",
      durationSeconds: 900,
    })
    .then((credentials) => {
      const proof = signCallerIdentity({
        region: REGION,
        credentials,
        headers: { "x-ddog-org-id": ORG },
        now: clock,
      });
      expect(proof.url).toBe(`https://sts.${REGION}.amazonaws.com`);
      expect(aws.identify(proof).arn).toBe(
        `arn:aws:sts::${ACCOUNT}:assumed-role/PawsDatadog/paws-c1`,
      );
      const swapped = { ...proof, headers: { ...proof.headers, "x-ddog-org-id": [OTHER_ORG] } };
      expect(() => aws.identify(swapped)).toThrow("SignatureDoesNotMatch");
    });
});

test("a matching role, organization and service account reads a permitted aggregate with no stored Datadog key", async () => {
  const w = await world();
  const connected = await w.connect();
  expect(connected.roleSessionArn).toBe(
    `arn:aws:sts::${ACCOUNT}:assumed-role/PawsDatadog/paws-${connected.connectionId}`,
  );
  w.map(SERVICE_ACCOUNT, connected.connectionId);
  await w.grant(connected.connectionId, "checkout@prod");

  expect((await w.registry.bind(w.channel)).definitions).toEqual([]);
  const test1 = await w.federation.test("W1");
  expect(test1).toMatchObject({ ok: true, failure: null });
  expect(test1.detail).toContain("2 in scope, 2 withheld");

  const bound = await w.registry.bind(w.channel);
  expect(bound.definitions.map((entry) => entry.name)).toEqual([searchName]);
  const answer = await bound.call(searchName, {});
  expect(answer.isError).toBeUndefined();
  expect(JSON.parse(answer.text)).toEqual({
    service: "checkout",
    env: "prod",
    monitors: [
      { id: 1, name: "Checkout p95", status: "Alert", type: "metric alert", priority: 2 },
      { id: 2, name: "Checkout errors", status: "OK", type: "metric alert", priority: 3 },
    ],
    withheld: 2,
  });
  expect(answer.text).not.toContain("secret query");
  expect(answer.text).not.toContain("DD-FED-TOKEN");
  expect(w.tokenReads).toEqual([]);

  const stored = await sqlRows(w.db, "SELECT connection_id FROM connection_secret");
  expect(stored).toEqual([]);
  const rows = await sqlRows<{ identity_kind: string; secret_source: string }>(
    w.db,
    "SELECT identity_kind, secret_source FROM connection",
  );
  expect(rows).toEqual([{ identity_kind: "workload_identity", secret_source: "aws" }]);
  expect(w.datadog.calls.every((call) => call.status === 200)).toBe(true);
  expect(w.requests().every((call) => call.token?.startsWith("DD-FED-TOKEN-"))).toBe(true);
  expect(w.datadog.calls.filter((call) => call.path === "/api/v2/delegated-token")).toHaveLength(1);
});

const CASES: [string, (w: Awaited<ReturnType<typeof world>>, id: string) => void, string][] = [
  ["no_mapping", () => undefined, "a missing mapping"],
  [
    "no_mapping",
    (w, id) => w.map(SERVICE_ACCOUNT, id, ORG, OTHER_ROLE),
    "a mapping for another role",
  ],
  [
    "no_mapping",
    (w, id) => w.map(SERVICE_ACCOUNT, id, OTHER_ORG),
    "a mapping in another organization",
  ],
  [
    "wrong_identity",
    (w, id) => w.map(OTHER_SERVICE_ACCOUNT, id),
    "a mapping to another service account",
  ],
  ["personal_account", (w, id) => w.map(PERSON, id), "a mapping to a person"],
  [
    "role",
    (w, id) => {
      w.map(SERVICE_ACCOUNT, id);
      w.aws.state.answerAs = "999988887777";
    },
    "a role answering as another AWS account",
  ],
  [
    "wrong_organization",
    (w, id) => {
      w.map(SERVICE_ACCOUNT, id);
      w.datadog.state.answerOrg = OTHER_ORG;
    },
    "a token for another organization",
  ],
];
for (const [failure, arrange, label] of CASES)
  test(`${label} leaves no usable grant`, async () => {
    const w = await world();
    const connected = await w.connect();
    arrange(w, connected.connectionId);
    await w.grant(connected.connectionId, "checkout@prod");
    const result = await w.federation.test("W1");
    expect({ failure: result.failure, ok: result.ok }).toEqual({
      failure: failure as never,
      ok: false,
    });
    expect((await w.federation.status("W1")).blocked).toBe(result.detail);
    expect((await w.registry.bind(w.channel)).definitions).toEqual([]);
    expect(w.requests().filter((call) => call.path === "/api/v1/monitor/search")).toEqual([]);
  });

test("with the switch off nothing is offered, set up or exchanged", async () => {
  const w = await world();
  const connected = await w.connect();
  w.map(SERVICE_ACCOUNT, connected.connectionId);
  await w.grant(connected.connectionId, "checkout@prod");
  await w.federation.test("W1");
  const bound = await w.registry.bind(w.channel);
  const before = w.datadog.calls.length;

  w.flag.on = false;
  expect((await bound.call(searchName, {})).isError).toBe(true);
  expect((await w.registry.bind(w.channel)).definitions).toEqual([]);
  expect(await w.federation.source().tools(w.channel)).toEqual([]);
  await expect(w.federation.status("W1")).rejects.toThrow(DatadogFederationError);
  await expect(w.federation.test("W1")).rejects.toThrow(DatadogFederationError);
  await expect(w.federation.save("W1", w.setup, "admin-W1")).rejects.toThrow(
    DatadogFederationError,
  );
  expect(w.datadog.calls.length).toBe(before);
});

test("an expired token is never sent: Paws renews it only while the switch and grant stay on", async () => {
  const w = await world();
  const connected = await w.connect();
  w.map(SERVICE_ACCOUNT, connected.connectionId);
  const granted = await w.grant(connected.connectionId, "checkout@prod");
  await w.federation.test("W1");
  const bound = await w.registry.bind(w.channel);
  expect((await bound.call(searchName, {})).isError).toBeUndefined();
  const exchanges = () =>
    w.datadog.calls.filter((call) => call.path === "/api/v2/delegated-token").length;
  expect(exchanges()).toBe(1);

  w.clock.at += 20 * 60_000;
  w.flag.on = false;
  const quiet = w.datadog.calls.length;
  expect((await bound.call(searchName, {})).isError).toBe(true);
  expect(w.datadog.calls.length).toBe(quiet);

  w.flag.on = true;
  const again = await w.registry.bind(w.channel);
  expect((await again.call(searchName, {})).isError).toBeUndefined();
  expect(exchanges()).toBe(2);

  await w.grants.revoke("W1", granted.id);
  w.clock.at += 20 * 60_000;
  const revoked = w.datadog.calls.length;
  expect((await again.call(searchName, {})).isError).toBe(true);
  expect(w.datadog.calls.length).toBe(revoked);
  expect(w.datadog.calls.every((call) => call.status === 200)).toBe(true);
});

test("a token Datadog revokes early is replaced once, then the read stops", async () => {
  const w = await world();
  const connected = await w.connect();
  w.map(SERVICE_ACCOUNT, connected.connectionId);
  await w.grant(connected.connectionId, "checkout@prod");
  await w.federation.test("W1");
  const bound = await w.registry.bind(w.channel);
  w.datadog.state.revoked.add("DD-FED-TOKEN-1");
  expect((await bound.call(searchName, {})).isError).toBeUndefined();
  w.datadog.mappings.length = 0;
  w.datadog.state.revoked.add("DD-FED-TOKEN-2");
  const answer = await bound.call(searchName, {});
  expect(answer).toEqual({ text: "Paws could not read that.", isError: true });
});

test("disconnect stops further requests and a saved change mints a new token", async () => {
  const w = await world();
  const first = await w.connect();
  w.map(SERVICE_ACCOUNT, first.connectionId);
  await w.grant(first.connectionId, "checkout@prod");
  await w.federation.test("W1");
  const bound = await w.registry.bind(w.channel);
  expect((await bound.call(searchName, {})).isError).toBeUndefined();

  await w.federation.save("W1", w.setup, "admin-W1");
  expect((await w.registry.bind(w.channel)).definitions).toEqual([]);
  await w.federation.test("W1");
  const rebound = await w.registry.bind(w.channel);
  expect((await rebound.call(searchName, {})).isError).toBeUndefined();
  expect(new Set(w.requests().map((call) => call.token))).toEqual(
    new Set(["DD-FED-TOKEN-1", "DD-FED-TOKEN-2"]),
  );

  await w.federation.disconnect("W1", "admin-W1");
  const after = w.datadog.calls.length;
  expect((await rebound.call(searchName, {})).isError).toBe(true);
  expect((await w.registry.bind(w.channel)).definitions).toEqual([]);
  expect((await w.federation.status("W1")).connected).toBeNull();
  expect(w.datadog.calls.length).toBe(after);
});

test("the same unauthorized resource is denied under both the federated and the token connection", async () => {
  const w = await world();
  const federated = await w.connect({ service: "payroll" });
  w.map(SERVICE_ACCOUNT, federated.connectionId);
  await w.federation.test("W1");
  const token = await w.connections.connect(
    { workspaceId: "W1", memberId: null },
    {
      provider: "datadog",
      identityKind: "provider_key",
      endpoint: MCP_ORIGIN,
      secret: {
        accessToken: "ddsat-scoped",
        refreshToken: null,
        expiresAt: w.clock.at + 86_400_000,
      },
      actorId: "admin-W1",
    },
  );
  w.tokenScope.resource = "payroll@prod";
  await w.grant(federated.connectionId, "checkout@prod");
  await w.grant(token.id, "checkout@prod");
  const federatedOnly = w.registryOf([w.federation.source()]);
  const tokenOnly = w.registryOf([w.tokenSource]);
  const searches = () =>
    w.requests().filter((call) => call.path === "/api/v1/monitor/search").length;
  const before = searches();

  for (const registry of [federatedOnly, tokenOnly]) {
    const bound = await registry.bind(w.channel);
    expect(bound.definitions.map((entry) => entry.name)).toEqual([searchName]);
    expect(await bound.call(searchName, {})).toEqual({
      text: "Paws isn't allowed to read that here.",
      isError: true,
    });
  }
  expect(searches()).toBe(before);
  expect(w.tokenReads).toEqual([]);

  const allowed = await w.grant(federated.connectionId, "payroll@prod");
  expect(
    (await (await federatedOnly.bind(w.channel)).call(searchName, {})).isError,
  ).toBeUndefined();
  await w.grants.revoke("W1", allowed.id);
  await w.grant(token.id, "payroll@prod");
  expect((await (await tokenOnly.bind(w.channel)).call(searchName, {})).isError).toBeUndefined();
  expect(searches()).toBe(before + 1);
  expect(w.tokenReads).toEqual(["payroll@prod"]);
});

test("the admin route is closed with the switch off, admin-only, and sets up, tests and disconnects", async () => {
  const w = await world();
  const settings = await useSettingsStore(w.home, sectionSettings(w.db));
  cleanup.push(() => settings.release());
  const audits: string[] = [];
  const route = async (
    method: string,
    path: string,
    body?: unknown,
    role = "admin",
    csrf = "csrf-1",
  ) => {
    const response = await handleDatadogFederationSettingsRequest(
      new Request(`http://127.0.0.1:8787${path}`, {
        method,
        headers: { "x-paws-csrf": csrf, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      {
        home: w.home,
        federation: w.federation,
        workspaceId: "W1",
        csrfToken: "csrf-1",
        role,
        userId: "admin-W1",
        audit: async (_action, subject) => {
          audits.push(subject);
        },
      },
    );
    return {
      status: response!.status,
      body: (await response!.json()) as DatadogFederationStatus & { error?: string },
    };
  };
  const base = "/api/settings/datadog-federation";

  expect((await route("GET", base)).status).toBe(404);
  await writeExperimentalSettings(w.home, { slackAgent: true });
  expect((await route("GET", base, undefined, "member")).status).toBe(403);
  expect((await route("PUT", base, w.setup, "admin", "wrong")).status).toBe(403);
  expect((await route("POST", base)).status).toBe(405);

  const empty = await route("GET", base);
  expect(empty.body.connected).toBeNull();
  expect(empty.body.eligibility.fallback).toBe(NO_FEDERATION_FALLBACK);
  expect(empty.body.eligibility.restOnly).toContain("REST API only");

  const refused = await route("PUT", base, { ...w.setup, site: "us1-fed" });
  expect(refused.status).toBe(400);
  expect(refused.body.error).toContain(NO_FEDERATION_FALLBACK);

  const saved = await route("PUT", base, w.setup);
  expect(saved.status).toBe(200);
  const arn = saved.body.connected!.roleSessionArn;
  expect(saved.body.steps.join("\n")).toContain(`arn_pattern ${arn}`);
  expect(saved.body.blocked).toBe("Run a read test before agents can use Datadog.");

  const failed = await route("POST", `${base}/test`);
  expect(failed.body.connected!.readTest?.failure).toBe("no_mapping");
  w.map(SERVICE_ACCOUNT, saved.body.connected!.connectionId);
  const passed = await route("POST", `${base}/test`);
  expect(passed.body.blocked).toBeNull();
  expect(JSON.stringify(passed.body)).not.toContain("DD-FED-TOKEN");

  const gone = await route("DELETE", base);
  expect(gone.body.connected).toBeNull();
  expect(audits).toEqual([
    `Saved Datadog federation eu1 for checkout@prod through ${ROLE}`,
    "Datadog federation read test: no_mapping",
    "Datadog federation read test: passed",
    "Disconnected Datadog federation",
  ]);
});
