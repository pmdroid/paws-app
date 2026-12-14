import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { readSlackAgentGate, useSettingsStore, writeExperimentalSettings } from "../src/config";
import { openConnections } from "../src/connections";
import { ulid } from "../src/core";
import { updateSettingSteps } from "../src/db";
import { handleConnectionAccessRequest, readConnectionLimits } from "../src/settings";
import { openToolGrants } from "../src/tool-grants";
import { openToolRegistry, type RegistryTool } from "../src/tool-registry";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { sectionSettings } from "./saved-settings";

const SECRET = "sk-SENTINEL-connection-access";
const PATH = "/api/settings/connections/access";
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Reads = { operation: string; connectionId: string; reason?: string }[];
type Entry = { destination: string; available: Reads; waiting: Reads };
type Listing = {
  grants: { id: string; channelId: string; modelProvider: string }[];
  preview: Entry[];
  limits: { saved: Record<string, unknown> };
  activity: { decision: string }[];
};

const offered: RegistryTool = {
  operation: "sentry.list_issues",
  description: "List issues",
  inputSchema: { type: "object", properties: { project: { type: "string" } } },
  resource: (args) => (typeof args.project === "string" ? args.project : null),
  origin: "https://sentry.example",
  fields: [],
  invoke: async () => ({}),
};

async function world() {
  const home = tempHome();
  const { db, close } = await tempStore();
  const saved = await useSettingsStore(home, sectionSettings(db));
  cleanups.push(close, () => saved.release());
  await writeExperimentalSettings(home, { slackAgent: true });
  const [w1, w2, maya, leo] = [ulid(), ulid(), ulid(), ulid()];
  await db.run(function* (q) {
    for (const id of [w1, w2])
      yield* q.exec(
        q.orm
          .insert(q.t.workspace)
          .values({ id, linearOrganizationId: `org-${id}`, name: "Acme", createdAt: 1 }),
      );
  });
  const enabled = async () => (await readSlackAgentGate(home)).enabled;
  const connections = openConnections({ db, secretsDir: join(home, "secrets"), enabled });
  const grants = openToolGrants({ db, connections, enabled });
  const sources = [{ id: "fake", tools: () => [offered] }];
  const registry = openToolRegistry({
    grants,
    connections,
    sources,
    enabled,
    saved: (workspaceId) => readConnectionLimits(db, workspaceId),
  });
  const connect = (workspaceId: string, endpoint = "https://sentry.example/api") =>
    connections.connect(
      { workspaceId, memberId: null },
      {
        provider: "sentry",
        identityKind: "app_installation",
        endpoint,
        externalInstallationId: `inst-${workspaceId}-${new URL(endpoint).hostname.length}`,
        secret: { accessToken: SECRET, refreshToken: null, expiresAt: null },
        actorId: null,
      },
    );
  const tools = { grants, registry, sources };
  const opts = { home, db, connections, tools, csrfToken: "csrf", role: "admin" };
  const call = async (workspaceId: string, method: string, path = PATH, body?: unknown) => {
    const response = (await handleConnectionAccessRequest(
      new Request(`http://127.0.0.1:8787${path}`, {
        method,
        headers: { "content-type": "application/json", "x-paws-csrf": "csrf" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      { ...opts, workspaceId },
    ))!;
    const text = await response.text();
    expect(text).not.toContain(SECRET);
    return { status: response.status, body: JSON.parse(text) as Listing };
  };
  const bind = (workspaceId: string, memberId: string) =>
    registry.bind({
      workspaceId,
      actor: { kind: "member", memberId },
      destination: { kind: "planning" },
      modelProvider: "runner",
      requestId: ulid(),
    });
  const bound = async (workspaceId: string, memberId: string) =>
    (await bind(workspaceId, memberId)).definitions.map((definition) => definition.name);
  const approve = (workspaceId: string) =>
    db.run((q) =>
      updateSettingSteps(q, `slack.channel:${workspaceId}`, () =>
        JSON.stringify({ teamId: "T0ONE", channelId: "C0ONE", generation: 1, revision: 0 }),
      ),
    );
  return { home, db, w1, w2, maya, leo, call, connect, bind, bound, approve };
}

const entry = (listing: Listing, destination: string) =>
  listing.preview.find((item) => item.destination === destination)!;
const rule = (connectionId: string, operation: string, destination = "planning") => ({
  connectionId,
  destination,
  operation,
  resource: "project-1",
});

test("the preview matches the registry per connection in two workspaces, and removing a rule stops the next bind", async () => {
  const w = await world();
  const [one, two] = [await w.connect(w.w1), await w.connect(w.w2)];
  const other = await w.connect(w.w1, "https://eu.sentry.example/api");
  await w.call(w.w1, "POST", PATH, rule(one.id, "sentry.list_issues"));
  await w.call(w.w1, "POST", PATH, rule(other.id, "sentry.list_issues"));
  const all = await w.call(w.w1, "POST", PATH, rule(one.id, "sentry.get_issue"));
  expect((await w.call(w.w1, "POST", PATH, rule(two.id, "sentry.list_issues"))).status).toBe(400);
  const planning = entry(all.body, "planning");
  expect(planning.available.map((read) => [read.operation, read.connectionId])).toEqual([
    ["sentry.list_issues", one.id],
  ]);
  expect(planning.waiting.map((read) => [read.operation, read.connectionId])).toEqual([
    ["sentry.list_issues", other.id],
    ["sentry.get_issue", one.id],
  ]);
  expect(planning.waiting[0]!.reason).toBe(
    "Paws has no tool that reads this connection in runs yet.",
  );
  for (const member of [w.maya, w.leo]) {
    expect(await w.bound(w.w1, member)).toEqual(["sentry_list_issues"]);
    expect(await w.bound(w.w2, member)).toEqual([]);
  }
  expect(entry((await w.call(w.w2, "GET")).body, "planning").available).toEqual([]);
  expect(all.body.activity).toEqual([]);

  const listed = all.body.grants;
  expect((await w.call(w.w2, "DELETE", `${PATH}/${listed[0]!.id}`)).status).toBe(404);
  for (const grant of listed) await w.call(w.w1, "DELETE", `${PATH}/${grant.id}`);
  expect(await w.bound(w.w1, w.leo)).toEqual([]);
  expect((await w.call(w.w1, "POST", PATH, rule(one.id, "x.list", "slack_dm"))).status).toBe(400);
  expect(entry((await w.call(w.w1, "GET")).body, "planning").available).toEqual([]);
});

test("channel rules need the approved channel and an API model, and saved limits lower what runs get", async () => {
  const w = await world();
  const one = await w.connect(w.w1);
  const channel = rule(one.id, "sentry.list_issues", "slack_channel");
  expect(
    (await w.call(w.w1, "POST", PATH, { ...channel, modelProvider: "anthropic" })).status,
  ).toBe(400);
  await w.approve(w.w1);
  expect((await w.call(w.w1, "POST", PATH, channel)).status).toBe(400);
  expect((await w.call(w.w1, "POST", PATH, { ...channel, modelProvider: "runner" })).status).toBe(
    400,
  );
  const saved = await w.call(w.w1, "POST", PATH, { ...channel, modelProvider: "anthropic" });
  expect(saved.body.grants.map((grant) => [grant.channelId, grant.modelProvider])).toEqual([
    ["C0ONE", "anthropic"],
  ]);
  expect(await w.bound(w.w1, w.maya)).toEqual([]);

  const limits = `${PATH}/limits`;
  expect((await w.call(w.w1, "PUT", limits, { planning: { calls: 999 } })).status).toBe(400);
  expect((await w.call(w.w1, "PUT", limits, { slack_dm: { calls: 1 } })).status).toBe(400);
  const lowered = await w.call(w.w1, "PUT", limits, { planning: { calls: 1, answerBytes: 100 } });
  expect(lowered.body.limits.saved).toEqual({ planning: { calls: 1, answerBytes: 100 } });
  await w.call(w.w1, "POST", PATH, rule(one.id, "sentry.list_issues"));
  const tools = await w.bind(w.w1, w.maya);
  const args = { project: "project-1" };
  expect((await tools.call("sentry_list_issues", args)).isError).toBeUndefined();
  expect((await tools.call("sentry_list_issues", args)).isError).toBe(true);
  expect((await w.bind(w.w2, w.maya)).definitions).toEqual([]);
  const activity = (await w.call(w.w1, "GET")).body.activity;
  expect(activity.map((row) => row.decision)).toContain("allow");
});

test("a member, a forged request or a disabled switch cannot reach access rules or limits", async () => {
  const w = await world();
  const options = {
    home: w.home,
    db: w.db,
    connections: undefined as never,
    tools: undefined as never,
    workspaceId: w.w1,
    csrfToken: "csrf",
  };
  const send = (method: string, role: string, csrf = "csrf", path = PATH) =>
    handleConnectionAccessRequest(
      new Request(`http://127.0.0.1:8787${path}`, {
        method,
        headers: { "x-paws-csrf": csrf },
        ...(method === "GET" || method === "DELETE" ? {} : { body: "{}" }),
      }),
      { ...options, role },
    );
  for (const method of ["GET", "POST"]) expect((await send(method, "member"))?.status).toBe(403);
  expect((await send("DELETE", "member", "csrf", `${PATH}/${ulid()}`))?.status).toBe(403);
  expect((await send("PUT", "member", "csrf", `${PATH}/limits`))?.status).toBe(403);
  expect((await send("POST", "admin", "forged"))?.status).toBe(403);
  expect((await send("PUT", "admin", "forged", `${PATH}/limits`))?.status).toBe(403);
  await writeExperimentalSettings(w.home, { slackAgent: false });
  expect((await send("GET", "admin"))?.status).toBe(404);
  expect((await send("PUT", "admin", "csrf", `${PATH}/limits`))?.status).toBe(404);
});
