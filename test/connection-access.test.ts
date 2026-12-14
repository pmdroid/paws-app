import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { readSlackAgentGate, useSettingsStore, writeExperimentalSettings } from "../src/config";
import { openConnections } from "../src/connections";
import { ulid } from "../src/core";
import { handleConnectionAccessRequest } from "../src/settings";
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

type Reads = { operation: string }[];
type Entry = { destination: string; available: Reads; waiting: Reads };
type Listing = { grants: { id: string }[]; preview: Entry[] };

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
  const registry = openToolRegistry({
    grants,
    connections,
    sources: [{ id: "fake", tools: () => [offered] }],
    enabled,
  });
  const connect = (workspaceId: string) =>
    connections.connect(
      { workspaceId, memberId: null },
      {
        provider: "sentry",
        identityKind: "app_installation",
        endpoint: "https://sentry.example/api",
        externalInstallationId: `inst-${workspaceId}`,
        secret: { accessToken: SECRET, refreshToken: null, expiresAt: null },
        actorId: null,
      },
    );
  const opts = { home, connections, tools: { grants, registry }, csrfToken: "csrf", role: "admin" };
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
  const bound = async (workspaceId: string, memberId: string) => {
    const tools = await registry.bind({
      workspaceId,
      actor: { kind: "member", memberId },
      destination: { kind: "planning" },
      modelProvider: "runner",
      requestId: ulid(),
    });
    return tools.definitions.map((definition) => definition.name);
  };
  return { home, w1, w2, maya, leo, call, connect, bound };
}

const entry = (listing: Listing, destination: string) =>
  listing.preview.find((item) => item.destination === destination)!;
const rule = (connectionId: string, operation: string, destination = "planning") => ({
  connectionId,
  destination,
  operation,
  resource: "project-1",
});

test("the preview matches the registry in two workspaces, removing a rule stops the next bind, and only planning or code rules are accepted", async () => {
  const w = await world();
  const [one, two] = [await w.connect(w.w1), await w.connect(w.w2)];
  await w.call(w.w1, "POST", PATH, rule(one.id, "sentry.list_issues"));
  const both = await w.call(w.w1, "POST", PATH, rule(one.id, "sentry.get_issue"));
  expect((await w.call(w.w1, "POST", PATH, rule(two.id, "sentry.list_issues"))).status).toBe(400);
  const planning = entry(both.body, "planning");
  expect(planning.available.map((read) => read.operation)).toEqual(["sentry.list_issues"]);
  expect(planning.waiting.map((read) => read.operation)).toEqual(["sentry.get_issue"]);
  for (const member of [w.maya, w.leo]) {
    expect(await w.bound(w.w1, member)).toEqual(["sentry_list_issues"]);
    expect(await w.bound(w.w2, member)).toEqual([]);
  }
  expect(entry((await w.call(w.w2, "GET")).body, "planning").available).toEqual([]);

  const listed = both.body.grants;
  expect((await w.call(w.w2, "DELETE", `${PATH}/${listed[0]!.id}`)).status).toBe(404);
  for (const grant of listed) await w.call(w.w1, "DELETE", `${PATH}/${grant.id}`);
  expect(await w.bound(w.w1, w.leo)).toEqual([]);
  for (const destination of ["slack_channel", "slack_dm"])
    expect((await w.call(w.w1, "POST", PATH, rule(one.id, "x.list", destination))).status).toBe(
      400,
    );
  expect(entry((await w.call(w.w1, "GET")).body, "planning").available).toEqual([]);
});

test("a member, a forged request or a disabled switch cannot reach access rules", async () => {
  const w = await world();
  const options = {
    home: w.home,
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
        ...(method === "POST" ? { body: "{}" } : {}),
      }),
      { ...options, role },
    );
  for (const method of ["GET", "POST"]) expect((await send(method, "member"))?.status).toBe(403);
  expect((await send("DELETE", "member", "csrf", `${PATH}/${ulid()}`))?.status).toBe(403);
  expect((await send("POST", "admin", "forged"))?.status).toBe(403);
  await writeExperimentalSettings(w.home, { slackAgent: false });
  expect((await send("GET", "admin"))?.status).toBe(404);
  expect((await send("POST", "admin"))?.status).toBe(404);
});
