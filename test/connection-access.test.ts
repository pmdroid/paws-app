import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { readSlackAgentGate, useSettingsStore, writeExperimentalSettings } from "../src/config";
import { openConnections } from "../src/connections";
import { ulid } from "../src/core";
import { replaceScopedCredentialSteps } from "../src/credentials";
import { readSetting, updateSetting } from "../src/db";
import { handleConnectionAccessRequest } from "../src/settings";
import { markSlackInstallationSteps } from "../src/slack";
import { openToolGrants, type ToolContext, type ToolDestination } from "../src/tool-grants";
import { openToolRegistry, type RegistryTool } from "../src/tool-registry";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { sectionSettings } from "./saved-settings";

const SECRET = "sk-SENTINEL-connection-access";
const OPS = { space: "ops", query: "db" };
const PATH = "/api/settings/connections/access";
const ORIGIN = "https://runbooks.example";
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Read = { grantId: string; connectionId: string; resource: string; reason?: string };
type Entry = { destination: string; modelProvider: string; bound: Read[]; waiting: Read[] };
type Channel = Extract<ToolDestination, { kind: "slack_channel" }> | null;
type Listing = { error?: string; channel: Channel; grants: { id: string }[]; preview: Entry[] };
type Body = Listing & { limits: { saved: unknown }; activity: unknown[] };

async function world() {
  const home = tempHome();
  const { db, close } = await tempStore();
  const settings = await useSettingsStore(home, sectionSettings(db));
  cleanups.push(close, () => settings.release());
  await writeExperimentalSettings(home, { slackAgent: true });
  const [w1, w2, maya, leo] = [ulid(), ulid(), ulid(), ulid()];
  const row = (id: string) => ({ id, linearOrganizationId: id, name: "Acme", createdAt: 1 });
  await db.run((q) => q.exec(q.orm.insert(q.t.workspace).values([w1, w2].map(row))));
  const enabled = async () => (await readSlackAgentGate(home)).enabled;
  const connections = openConnections({ db, secretsDir: join(home, "secrets"), enabled });
  const grants = openToolGrants({ db, connections, enabled });
  const confirmed = new Map<string, string>();
  const tool = (connectionId: string): RegistryTool => ({
    operation: "runbooks.search_titles",
    description: "Search runbook titles in one space.",
    inputSchema: {
      type: "object",
      properties: {
        space: { type: "string", $ref: "#/$defs/space" },
        query: { type: "string", minLength: 1 },
      },
      required: ["space", "query"],
      additionalProperties: false,
      $defs: { space: { enum: ["ops", "web"] } },
    },
    resource: (args) => (typeof args.space === "string" ? args.space : null),
    origin: ORIGIN,
    connectionId,
    fields: ["titles"],
    invoke: async ({ resource }) => ({ titles: `${resource}: ${"timeouts ".repeat(40)}` }),
  });
  const tools = ({ workspaceId }: ToolContext) =>
    confirmed.has(workspaceId) ? [confirmed.get(workspaceId)!] : [];
  const sources = [{ id: "runbooks", tools: (context: ToolContext) => tools(context).map(tool) }];
  const saved = async (workspaceId: string) =>
    JSON.parse((await readSetting(db, `connections.limits:${workspaceId}`)) ?? "{}") as object;
  const registry = openToolRegistry({ grants, connections, sources, enabled, saved });
  const secret = { accessToken: SECRET, refreshToken: null, expiresAt: null };
  const input = { provider: "runbooks", endpoint: `${ORIGIN}/mcp`, secret, actorId: null };
  const connect = async (workspaceId: string, externalInstallationId: string) => {
    const made = { ...input, identityKind: "provider_key" as const, externalInstallationId };
    return (await connections.connect({ workspaceId, memberId: null }, made)).id;
  };
  const options = { home, db, connections, tools: { grants, registry }, csrfToken: "csrf" };
  const call = async (
    workspaceId: string,
    method: string,
    path = PATH,
    body: unknown = {},
    extra: { role?: string; csrf?: string } = {},
  ) => {
    const sent = method === "GET" || method === "DELETE" ? {} : { body: JSON.stringify(body) };
    const response = (await handleConnectionAccessRequest(
      new Request(`http://127.0.0.1:8787${path}`, {
        method,
        headers: { "content-type": "application/json", "x-paws-csrf": extra.csrf ?? "csrf" },
        ...sent,
      }),
      { ...options, workspaceId, role: extra.role ?? "admin", userId: maya },
    ))!;
    const text = await response.text();
    expect(text).not.toContain(SECRET);
    return { status: response.status, body: JSON.parse(text) as Body };
  };
  const context = (workspaceId: string, destination: string, memberId: string) =>
    ({
      ...{ workspaceId, requestId: ulid(), modelProvider: "runner" },
      ...{ actor: { kind: "member", memberId }, destination: { kind: destination } },
    }) as ToolContext;
  const team = (workspaceId: string) => (workspaceId === w1 ? "T0ONE" : "T0TWO");
  const install = (workspaceId: string, generation: number) =>
    db.transaction(function* (q) {
      const slack = (workspace: string) => ({ kind: "slack" as const, workspace });
      const token = { accessToken: "x", refreshToken: null, expiresAtMs: null, scope: "" };
      const installed = JSON.stringify({ ...token, teamId: team(workspaceId), botUserId: "UB" });
      const teamKey = slack(`team:${team(workspaceId)}`);
      const dir = join(home, "secrets");
      yield* replaceScopedCredentialSteps(q, dir, teamKey, workspaceId, 0);
      yield* replaceScopedCredentialSteps(q, dir, slack(workspaceId), installed, 0);
      yield* markSlackInstallationSteps(q, workspaceId, generation);
    });
  for (const id of [w1, w2]) await install(id, 1);
  const approve = (workspaceId: string, channelId: string, revision: number) =>
    updateSetting(db, `slack.channel:${workspaceId}`, () =>
      JSON.stringify({ teamId: team(workspaceId), channelId, generation: 1, revision }),
    );
  const fixture = { home, db, w1, w2, maya, leo, grants, registry, confirmed };
  return { ...fixture, connect, call, approve, install, context };
}

const OPERATION = "runbooks.search_titles";
const rule = (connectionId: string, resource: string, destination = "planning") =>
  ({ connectionId, destination, operation: OPERATION, resource }) as const;

test("every preview entry matches authorize() plus bind() for two actors in two workspaces", async () => {
  const w = await world();
  const [first, second] = [await w.connect(w.w1, "first"), await w.connect(w.w1, "second")];
  const w2conn = await w.connect(w.w2, "other");
  await w.approve(w.w1, "C0ONE", 0);
  for (const id of [first, second]) await w.call(w.w1, "POST", PATH, rule(id, "ops"));
  const order = await w.grants.list(w.w1);
  const confirmed = order[1]!.connectionId;
  w.confirmed.set(w.w1, confirmed);
  w.confirmed.set(w.w2, w2conn);
  await w.call(w.w1, "POST", PATH, rule(confirmed, "web", "code"));
  await w.call(w.w1, "POST", PATH, rule(confirmed, "finance", "code"));
  const channel = { ...rule(confirmed, "web", "slack_channel"), modelProvider: "anthropic" };
  const shown = { ...channel, channelId: "C0ONE", revision: 0 };
  expect((await w.call(w.w1, "POST", PATH, shown)).status).toBe(200);
  await w.call(w.w2, "POST", PATH, rule(w2conn, "ops"));
  expect((await w.call(w.w2, "POST", PATH, rule(first, "ops"))).status).toBe(400);

  for (const workspaceId of [w.w1, w.w2]) {
    const listing = (await w.call(workspaceId, "GET")).body;
    for (const entry of listing.preview.filter((e) => e.destination !== "slack_channel"))
      for (const actor of [w.maya, w.leo]) {
        const context = w.context(workspaceId, entry.destination, actor);
        const bound = await w.registry.bind(context);
        for (const read of [...entry.bound, ...entry.waiting]) {
          const args = { ...OPS, space: read.resource };
          const answer = await bound.call("runbooks_search_titles", args);
          const served = answer.isError !== true;
          // `finance` binds, but call() refuses it against the tool's schema.
          expect(served).toBe(entry.bound.includes(read) && read.resource !== "finance");
          if (served) expect(bound.dependencies().at(-1)?.grantId).toBe(read.grantId);
        }
      }
  }

  const [planning, code, slack] = (await w.call(w.w1, "GET")).body.preview;
  expect(planning!.waiting.map((read) => read.reason)).toEqual([
    "No tool reads with this connection.",
    `An earlier rule for this read, on connection ${order[0]!.connectionId}, is used first.`,
  ]);
  // The preview reports binding only: `finance` binds, and call() alone refuses it by schema.
  expect(code!.bound.map((read) => read.resource)).toEqual(["web", "finance"]);
  expect(code!.waiting).toEqual([]);
  const coding = await w.registry.bind(w.context(w.w1, "code", w.maya));
  const refused = await coding.call("runbooks_search_titles", { ...OPS, space: "finance" });
  expect(refused).toEqual({ text: "The arguments don't match the tool's schema.", isError: true });
  // Channel chat never binds connection tools, so a channel rule waits however it is set.
  expect(slack!.bound).toEqual([]);
  expect(slack!.waiting[0]!.reason).toBe("Slack channel chat doesn't offer connection tools yet.");
});

test("removing a rule fails the next call, and limits cap answers or bind nothing when unreadable", async () => {
  const w = await world();
  const id = await w.connect(w.w1, "only");
  w.confirmed.set(w.w1, id);
  const added = await w.call(w.w1, "POST", PATH, rule(id, "ops"));
  const bound = await w.registry.bind(w.context(w.w1, "planning", w.leo));
  expect((await bound.call("runbooks_search_titles", OPS)).isError).toBeUndefined();

  const limits = `${PATH}/limits`;
  expect((await w.call(w.w1, "PUT", limits, { planning: { answerBytes: 0 } })).status).toBe(400);
  const one = await w.call(w.w1, "PUT", limits, { planning: { answerBytes: 1 } });
  expect(one.body.limits.saved).toEqual({ planning: { answerBytes: 1 } });
  const tiny = await w.registry.bind(w.context(w.w1, "planning", w.leo));
  const answer = await tiny.call("runbooks_search_titles", OPS);
  expect(Buffer.byteLength(answer.text)).toBeLessThanOrEqual(1);

  await updateSetting(w.db, `connections.limits:${w.w1}`, () => "{");
  const broken = (await w.call(w.w1, "GET")).body;
  expect(broken.limits.saved).toBeNull();
  expect(broken.preview.find((e) => e.destination === "planning")!.waiting[0]!.reason).toBe(
    "Paws can't read the disclosure limits, so it offers no tools.",
  );
  expect((await w.grants.allowed(w.context(w.w1, "planning", w.leo))).length).toBe(1);
  expect((await w.registry.bind(w.context(w.w1, "planning", w.leo))).definitions).toEqual([]);

  await updateSetting(w.db, `connections.limits:${w.w1}`, () => "{}");
  expect((await w.call(w.w2, "DELETE", `${PATH}/${added.body.grants[0]!.id}`)).status).toBe(404);
  await w.call(w.w1, "DELETE", `${PATH}/${added.body.grants[0]!.id}`);
  expect(await bound.call("runbooks_search_titles", OPS)).toEqual({
    text: "Paws isn't allowed to read that here.",
    isError: true,
  });
});

test("a channel rule needs an API model and the channel and revision the admin saw", async () => {
  const w = await world();
  const id = await w.connect(w.w1, "only");
  const channel = { ...rule(id, "ops", "slack_channel"), channelId: "C0ONE", revision: 0 };
  const post = async (body: object) => (await w.call(w.w1, "POST", PATH, body)).status;
  expect(await post({ ...channel, modelProvider: "anthropic" })).toBe(409);
  await w.approve(w.w1, "C0ONE", 0);
  expect((await w.call(w.w1, "GET")).body.channel).toMatchObject({ channelId: "C0ONE" });
  expect(await post(channel)).toBe(400);
  expect(await post({ ...channel, modelProvider: "runner" })).toBe(400);
  await w.approve(w.w1, "C0TWO", 1);
  const stale = await w.call(w.w1, "POST", PATH, { ...channel, modelProvider: "openai" });
  expect(stale.status).toBe(409);
  expect(stale.body.error).toStartWith("The approved Slack channel changed.");
  const shown = { ...channel, channelId: "C0TWO", revision: 1 };
  expect(await post({ ...shown, modelProvider: "openrouter" })).toBe(200);
  // Another admin replaces the approval after the first check, before the insert's transaction.
  const grant = w.grants.grant;
  w.grants.grant = async (...args) => (await w.approve(w.w1, "C0TWO", 2), grant(...args));
  expect(await post({ ...shown, resource: "web", modelProvider: "openai" })).toBe(409);
  expect((await w.call(w.w1, "GET")).body.grants.length).toBe(1);
  await w.install(w.w1, 2);
  expect((await w.call(w.w1, "GET")).body.channel).toBeNull();
  expect(await post({ ...shown, revision: 2, resource: "web", modelProvider: "openai" })).toBe(409);
});

test("a member, a forged CSRF token or the switch off cannot reach any method", async () => {
  const w = await world();
  const routes = Object.entries({ GET: PATH, POST: PATH, PUT: `${PATH}/limits` });
  routes.push(["DELETE", `${PATH}/${ulid()}`]);
  for (const [method, path] of routes) {
    expect((await w.call(w.w1, method, path, {}, { role: "member" })).status).toBe(403);
    expect((await w.call(w.w1, method, path, {}, { csrf: "forged" })).status).toBe(403);
  }
  await writeExperimentalSettings(w.home, { slackAgent: false });
  for (const [method, path] of routes) expect((await w.call(w.w1, method, path)).status).toBe(404);
});
