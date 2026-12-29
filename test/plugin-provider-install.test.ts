import { noPlugins } from "./no-plugins";
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  createFakeNpmRegistry,
  createNamedPluginInstall,
  createPluginPackages,
  handlePluginPackages,
} from "../src/plugin-packages";
import {
  agentProviderChoicesSteps,
  listPluginAuditSteps,
  pluginPackagesSteps,
  postgresDb,
} from "../src/db";
import { MOVED_PLUGINS, type MovedPlugin } from "../src/plugins";
import { providerServes } from "../src/db/inference-route";
import { TEST_AGENTS, TEST_SIGN_INS } from "./agent-facts";
import { ownAgents, ownInferenceProviders } from "./plugin-sources";
import { archive } from "./packaged-plugin";
import { tempStore } from "./pglite";
import { workspaceWithRunners, NOW } from "./runner-slot-fixture";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

const own = (kind: MovedPlugin["kind"], id: string, more: Partial<MovedPlugin> = {}) => ({
  ...{ kind, id, label: `Own ${id}`, package: `@pmdroid/paws-plugin-${id}`, release: null },
  ...more,
});
/* Why: The names are those of the test catalogue, so the rules for a running provider hold too. */
const MOVED: MovedPlugin[] = [
  own("inference-provider", "north", { agents: ["claude", "codex"] }),
  own("inference-provider", "anthropic", { agents: ["claude"] }),
  own("inference-provider", "openai", { agents: ["codex"] }),
  own("agent-provider", "claude", { usualProvider: "anthropic" }),
  own("agent-provider", "codex", { usualProvider: "openai" }),
  own("issue-provider", "linear"),
];

function packed({ kind, id, label, package: name }: MovedPlugin, version = "1.0.0") {
  const code = `export default () => ${JSON.stringify(id + version)};`;
  const sha256 = createHash("sha256").update(code).digest("hex");
  const manifest = {
    ...{ format: 1, package: name, version, id, kind, label, apiVersion: 1, needs: [] },
    ...{ entry: "plugin.js", sha256 },
  };
  return new Uint8Array(
    archive([
      { path: "package/package.json", body: "{}" },
      { path: "package/paws-plugin.json", body: JSON.stringify(manifest) },
      { path: "package/plugin.js", body: code },
    ]),
  );
}

type Choices = { id: string; providers: { id: string }[] };
type Answer = {
  error: string;
  removed: boolean;
  available: Choices[];
  preview: Choices;
};

async function fixture() {
  const { db, close } = await tempStore();
  cleanups.push(close);
  const { workspace, userId } = await workspaceWithRunners(db);
  const actor = { workspaceId: workspace.id, userId };
  const missing = new Set<string>();
  const built: string[] = [];
  const during = new Map<string, () => Promise<unknown>>();
  const versions = new Map<string, string>();
  const plugin = (id: string) => MOVED.find((entry) => entry.id === id)!;
  const packages = createPluginPackages({
    store: db,
    registry: createFakeNpmRegistry().registry,
    now: () => NOW,
    moved: MOVED,
    clone: {
      version: async (name) =>
        missing.has(name) || !MOVED.some((entry) => entry.package === name)
          ? null
          : (versions.get(name) ?? "1.0.0"),
      pack: async (name) => {
        const found = MOVED.find((entry) => entry.package === name)!;
        built.push(found.id);
        const meanwhile = during.get(found.id);
        during.delete(found.id);
        await meanwhile?.();
        return packed(found, versions.get(name));
      },
    },
  });
  const call = async (method: string, body?: unknown, query = "") => {
    const file = body instanceof Uint8Array;
    const response = await handlePluginPackages(
      new Request(`http://127.0.0.1/api/settings/plugin-packages${query}`, {
        method,
        headers: {
          "content-type": file ? "application/gzip" : "application/json",
          "x-paws-csrf": "token",
        },
        ...(body === undefined
          ? {}
          : { body: file ? new Blob([new Uint8Array(body)]) : JSON.stringify(body) }),
      }),
      {
        store: db,
        packages,
        installed: noPlugins,
        csrfToken: "token",
        principal: actor as Parameters<typeof handlePluginPackages>[1]["principal"],
      },
    );
    return { status: response.status, body: (await response.json()) as Answer };
  };
  const installed = async () =>
    (await db.run(pluginPackagesSteps)).map(({ pluginId }) => pluginId).toSorted();
  const current = async (agent: string) =>
    (await db.run((q) => agentProviderChoicesSteps(q, agent))).current;
  return {
    db,
    actor,
    packages,
    plugin,
    missing,
    built,
    during,
    versions,
    call,
    installed,
    current,
  };
}

const clone = ({ package: name }: MovedPlugin, provider?: string) => ({
  ...{ package: name, source: "clone" },
  ...(provider && { provider }),
});

test("the list of an agent offers its usual provider first, then the others that fit", async () => {
  const { call, plugin, missing } = await fixture();
  missing.add(plugin("north").package);
  const { available } = (await call("GET")).body;
  const offered = (id: string) => available.find((entry) => entry.id === id);
  expect(offered("claude")!.providers).toEqual([
    {
      ...{ id: "anthropic", label: "Own anthropic", package: "@pmdroid/paws-plugin-anthropic" },
      ...{ installed: false, source: "clone" },
    },
    {
      ...{ id: "north", label: "Own north", package: "@pmdroid/paws-plugin-north" },
      ...{ installed: false, source: null },
    },
  ]);
  expect(offered("linear")).not.toHaveProperty("providers");
});

test("an agent comes with the picked provider, which becomes its default", async () => {
  const { db, actor, call, plugin, installed, current } = await fixture();
  expect((await call("POST", clone(plugin("claude"), "north"))).status).toBe(200);
  expect(await installed()).toEqual(["claude", "north"]);
  expect(await current("claude")).toBe("north");
  const log = await db.run((q) =>
    listPluginAuditSteps(q, actor.workspaceId, { id: "claude", package: null }),
  );
  expect(log).toContainEqual(
    expect.objectContaining({ action: "agent.default_provider", subject: "claude: north" }),
  );
});

test("without a pick an agent gets its usual provider, also from a file", async () => {
  const { call, plugin, installed, current } = await fixture();
  const file = packed(plugin("claude"));
  expect((await call("POST", file, "?preview=1")).body.preview.providers?.[0]?.id).toBe(
    "anthropic",
  );
  expect((await call("POST", file)).status).toBe(200);
  expect(await installed()).toEqual(["anthropic", "claude"]);
  expect(await current("claude")).toBe("anthropic");
});

test("nothing is installed when the provider doesn't fit or can't be fetched", async () => {
  const { call, plugin, missing, installed } = await fixture();
  expect(await call("POST", clone(plugin("claude"), "openai"))).toMatchObject({
    status: 400,
    body: { error: "Own claude can't use this provider. Pick another one." },
  });
  missing.add(plugin("anthropic").package);
  expect(await call("POST", clone(plugin("claude")))).toMatchObject({
    status: 400,
    body: {
      error:
        "Paws can't get the Own anthropic plugin by itself here. Install it from a file first.",
    },
  });
  expect(await installed()).toEqual([]);
});

test("an update of an agent leaves its provider alone", async () => {
  const { call, plugin, versions, built, current } = await fixture();
  await call("POST", clone(plugin("claude"), "north"));
  built.length = 0;
  versions.set(plugin("claude").package, "1.1.0");
  versions.set(plugin("north").package, "1.1.0");
  expect((await call("POST", clone(plugin("claude")))).status).toBe(200);
  expect(built).toEqual(["claude"]);
  expect(await current("claude")).toBe("north");
});

test("a provider that an installed agent uses stays until the agent has another one", async () => {
  const { call, plugin, installed } = await fixture();
  await call("POST", clone(plugin("claude"), "anthropic"));
  await call("POST", clone(plugin("north")));
  const remove = () => call("DELETE", { package: plugin("anthropic").package });
  expect((await remove()).body.error).toContain("uses this provider. Pick another one");
  expect(await call("PUT", { agent: "claude", provider: "openai" })).toMatchObject({ status: 400 });
  expect(await call("PUT", { agent: "claude", provider: "north" })).toMatchObject({
    status: 200,
  });
  expect(await remove()).toMatchObject({ status: 200, body: { removed: true } });
  expect(await installed()).toEqual(["claude", "north"]);
});

test("Paws installs the agents and providers that a paws.yaml names, and only from its own list", async () => {
  const { packages, installed, built, current } = await fixture();
  let synced = 0;
  const install = createNamedPluginInstall({
    packages,
    installed: { off: false, sync: async () => (synced++, true) },
  });
  expect(
    await install([
      { agent: "claude", provider: "north" },
      { agent: "codex" },
      { agent: "stranger", provider: "anthropic" },
      { agent: "claude", provider: "not-ours" },
    ]),
  ).toBeNull();
  expect(await installed()).toEqual(["claude", "codex", "north", "openai"]);
  expect(await current("claude")).toBe("anthropic");
  expect(synced).toBe(1);
  built.length = 0;
  expect(await install([{ agent: "codex" }])).toBeNull();
  expect(built).toEqual([]);
  const off = createNamedPluginInstall({
    packages,
    installed: { off: true, sync: async () => true },
  });
  expect(await off([{ agent: "claude", provider: "anthropic" }])).toBeNull();
  expect(await installed()).not.toContain("anthropic");
});

test("what Paws installs by itself never replaces a version that an admin installs meanwhile", async () => {
  const { db, packages, plugin, during, call } = await fixture();
  for (const id of ["anthropic", "claude"])
    during.set(id, () => call("POST", packed(plugin(id), "0.9.0")));
  await packages.installNamed({ agent: "claude" });
  const rows = await db.run(pluginPackagesSteps);
  expect(rows.map(({ pluginId, version }) => `${pluginId} ${version}`).toSorted()).toEqual([
    "anthropic 0.9.0",
    "claude 0.9.0",
  ]);
});

test("a failed automatic install says why, and isn't tried again at once", async () => {
  const { packages, plugin, missing, installed } = await fixture();
  let time = 0;
  const install = createNamedPluginInstall({
    packages,
    installed: { off: false, sync: async () => false },
    now: () => time,
  });
  missing.add(plugin("anthropic").package);
  const problem = expect.stringContaining("Install it from a file first.");
  expect(await install([{ agent: "claude" }])).toEqual(problem);
  missing.clear();
  expect(await install([{ agent: "claude" }])).toEqual(problem);
  time += 6 * 60_000;
  expect(await install([{ agent: "claude" }])).toBeNull();
  expect(await installed()).toEqual(["anthropic", "claude"]);
});

test("a slow automatic install doesn't hold work forever, and runs only once", async () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  let started = 0;
  const install = createNamedPluginInstall({
    packages: { installNamed: () => (started++, promise) },
    installed: { off: false, sync: async () => true },
    waitMs: 5,
  });
  const named = [{ agent: "claude" }];
  const running = "The installation is still running.";
  expect(await Promise.all([install(named), install(named)])).toEqual([running, running]);
  expect(started).toBe(1);
  resolve();
  expect(await install(named)).toBeNull();
});

test("the list of providers that fit an agent is what the plugins themselves say", async () => {
  const { db } = await tempStore().then((opened) => (cleanups.push(opened.close), opened));
  const agents = MOVED_PLUGINS.filter(({ kind }) => kind === "agent-provider");
  const providers = MOVED_PLUGINS.filter(({ kind }) => kind === "inference-provider");
  const real = postgresDb(db.orm, TEST_AGENTS, undefined, TEST_SIGN_INS, undefined, {
    agent: (id) => ownAgents().find(({ definition }) => definition.name === id)?.inference,
    providers: ownInferenceProviders().map(({ definition, label, endpoints = {} }) => ({
      ...{ name: definition.name, label, endpoints },
    })),
  });
  await real.run((q) => {
    for (const { id, usualProvider } of agents) {
      expect([id, q.inference?.agent(id)?.usualProvider]).toEqual([id, usualProvider]);
      const listed = providers.filter((provider) => provider.agents?.includes(id));
      const serving = providers.filter((provider) => providerServes(q, id, provider.id));
      expect([id, listed.map((p) => p.id)]).toEqual([id, serving.map((p) => p.id)]);
    }
    return q.all(q.orm.select({ id: q.t.pluginPackage.package }).from(q.t.pluginPackage));
  });
});
