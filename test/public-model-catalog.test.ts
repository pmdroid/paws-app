import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createModelsDev, decodeCatalog } from "../packages/plugin-models-dev/src";
import { createProvider as openai } from "../packages/plugin-openai/src/plugin";
import { createProvider as anthropic } from "../packages/plugin-anthropic/src/plugin";
import { createProvider as openrouter } from "../packages/plugin-openrouter/src/plugin";
import { FakeClock } from "../src/core";
import {
  inferenceModelSteps,
  modelsDevPricesSteps,
  saveModelsDevPricesSteps,
  setWorkspacePluginSwitchSteps,
} from "../src/db";
import { createModelPrices, createSharedCatalog, modelsDevPrices } from "../src/model-prices";
import {
  activeCatalog,
  packPluginPackage,
  createFakeNpmRegistry,
  createPluginPackages,
  startInstalledPlugins,
} from "../src/plugin-packages";
import type { ModelCatalog } from "../src/plugins";
import { createRunnerModelCatalog } from "../src/runner-models";
import { packagedPlugin, storePlugin } from "./packaged-plugin";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { ownAgents } from "./plugin-sources";
import { workspaceWithRunners, NOW } from "./runner-slot-fixture";

const document = {
  broken: "missing",
  openai: {
    models: {
      exact: {
        id: "gpt-different",
        tool_call: true,
        name: "Different",
        cost: { input: 2, output: 10 },
      },
      "gpt-9": { id: "gpt-9", cost: { input: 0, output: 0 } },
      invalid: { id: 9 },
      bad: { id: "bad", cost: { input: -1, output: 3 } },
      invalidCache: { id: "broken-cache", cost: { input: 2, output: 3, cache_read: -1 } },
      old: { id: "gpt-old", status: "deprecated", cost: { input: 1, output: 3 } },
    },
  },
  anthropic: {
    models: {
      exact: { id: "gpt-different", cost: { input: 5, output: 15, cache_read: 0.25 } },
      "claude-9": { id: "claude-9", tool_call: true, limit: { context: 1500 } },
    },
  },
};

test("the public catalog is bounded, coalesces requests and keeps listing keys distinct from model IDs", async () => {
  const clock = new FakeClock(NOW);
  const calls: RequestInit[] = [];
  const source = createModelsDev(async (_url, init) => {
    calls.push(init);
    return Response.json(document);
  });
  const read = createSharedCatalog(() => source, { now: () => clock.now() });
  const [one, two] = await Promise.all([read(), read()]);
  expect(one).toBe(two);
  expect(await read()).toBe(one);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toEqual({
    credentials: "omit",
    redirect: "error",
    signal: expect.any(AbortSignal),
  });
  expect(one.get("openai")?.has("invalid")).toBe(false);
  expect(one.get("openai")?.get("bad")?.usdPerMillionTokens).toBeNull();
  expect(one.get("openai")?.get("exact")?.id).toBe("gpt-different");
  expect(one.get("openai")?.get("old")?.status).toBe("deprecated");
  const prices = modelsDevPrices(one, ownAgents(), [
    { agent: "codex", model: "gpt-different" },
    { agent: "codex", model: "exact" },
    { agent: "opencode", model: "anthropic/exact" },
    { agent: "codex", model: "old" },
    { agent: "codex", model: "gpt-9" },
    { agent: "codex", model: "bad" },
    { agent: "codex", model: "invalidCache" },
  ]);
  expect(
    prices.map(({ model, inputMicros, cachedReadMicros }) => [
      model,
      inputMicros,
      cachedReadMicros,
    ]),
  ).toEqual([
    ["exact", 2_000_000, 2_000_000],
    ["anthropic/exact", 5_000_000, 250_000],
    ["old", 1_000_000, 1_000_000],
    ["gpt-9", 0, 0],
  ]);
  clock.advance(60_000);
  expect(await read()).not.toBe(one);
  expect(calls).toHaveLength(2);
});

test("a stalled source times out and invalid or oversized documents can be retried", async () => {
  let stalled = true;
  const source: ModelCatalog = {
    definition: {
      kind: "model-catalog",
      name: "other",
      apiVersion: 1,
      implementationVersion: "1.0.0",
      needs: [],
    },
    async read() {
      return stalled ? new Promise<never>(() => undefined) : decodeCatalog(document);
    },
  };
  const read = createSharedCatalog(() => source, { timeoutMs: 25 });
  await expect(read()).rejects.toThrow();
  const stop = new AbortController();
  const closing = createSharedCatalog(() => source, { shutdown: stop.signal })();
  await Promise.resolve();
  stop.abort(new Error("Paws is stopping."));
  await expect(closing).rejects.toThrow("Paws is stopping.");
  stalled = false;
  expect((await read()).size).toBe(2);
  const chunk = new Uint8Array(1024 * 1024);
  let count = 0;
  const large = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (++count <= 33) controller.enqueue(chunk);
      else controller.close();
    },
  });
  const replies = [
    new Response(large),
    Response.json({}),
    Response.json([]),
    new Response("broken"),
    Response.json(document),
  ];
  const retry = createSharedCatalog(() => createModelsDev(async () => replies.shift()!));
  await expect(retry()).rejects.toThrow("32 MB");
  for (let i = 0; i < 3; i++) await expect(retry()).rejects.toThrow();
  expect((await retry()).size).toBe(2);
});

test("one refresh serves agent usage, both makers and runner suggestions, with an independent native provider", async () => {
  const { db, close } = await tempStore();
  try {
    const { userId, workspace } = await workspaceWithRunners(db);
    const principal = { userId, workspaceId: workspace.id };
    await seed(db, (q) =>
      q.orm.insert(q.t.agentUsage).values({
        id: "catalog",
        commandId: "catalog",
        agent: "codex",
        model: "exact",
        reported: true,
        observedAt: NOW,
        workspaceId: workspace.id,
        ownerUserId: userId,
      }),
    );
    const clock = new FakeClock(NOW);
    let calls = 0,
      native = 0;
    let answer = () => Response.json(document);
    const source = createModelsDev(async () => {
      calls++;
      return answer();
    });
    const now = () => clock.now();
    const catalog = createSharedCatalog(() => source, { now });
    const independent = openrouter(async () => {
      native++;
      return Response.json({
        data: [
          {
            id: "own",
            name: "Native",
            context_length: 8000,
            supported_parameters: ["tools"],
            pricing: { prompt: "0", completion: "0" },
          },
        ],
      });
    });
    const providers = [openai(), anthropic(), independent];
    const prices = createModelPrices(db, { catalog, agents: ownAgents, providers, now });
    const runner = createRunnerModelCatalog({
      publicCatalog: catalog,
      agents: ownAgents,
      store: db,
      now,
    });
    const listed = (provider: string, model: string) =>
      db.run((q) => inferenceModelSteps(q, provider, model));
    const ids = async () =>
      (await runner.read(principal)).flatMap((entry) => entry.models.map(({ id }) => id));
    const refresh = () => Promise.all([prices.refresh(), runner.refreshDefaults()]);
    expect((await refresh())[0]).toBe(1);
    expect([calls, native]).toEqual([1, 1]);
    const choices = await ids();
    expect(choices).toContain("gpt-different");
    expect(choices).toContain("claude-9");
    expect(choices).not.toContain("gpt-old");
    expect(await listed("openai", "gpt-different")).toMatchObject({
      inputMicros: 2_000_000,
      label: "Different",
    });
    expect(await listed("anthropic", "gpt-different")).toMatchObject({ inputMicros: 5_000_000 });
    expect(await listed("openai", "gpt-old")).toBeUndefined();
    const saved = await db.run(modelsDevPricesSteps);
    expect(saved).toMatchObject([{ inputMicros: 2_000_000 }]);
    clock.advance(6 * 3_600_000);
    answer = () => Response.json({});
    await refresh();
    expect([calls, native]).toEqual([2, 2]);
    expect(await listed("openrouter", "own")).toMatchObject({ fetchedAt: clock.now() });
    expect(await listed("openai", "gpt-different")).toMatchObject({ fetchedAt: NOW, listed: true });
    expect(await ids()).toEqual(choices);
    answer = () =>
      Response.json({ openai: { models: { newer: { id: "gpt-10" } } }, anthropic: "broken" });
    await refresh();
    expect([calls, native]).toEqual([3, 3]);
    expect(await ids()).toContain("claude-9");
    expect(await ids()).toContain("gpt-10");
    expect(await listed("openai", "gpt-different")).toMatchObject({
      inputMicros: 2_000_000,
      listed: false,
    });
    expect(await listed("anthropic", "gpt-different")).toMatchObject({
      inputMicros: 5_000_000,
      listed: true,
    });
    expect(await db.run(modelsDevPricesSteps)).toEqual(saved);
    clock.advance(6 * 3_600_000);
    answer = () =>
      Response.json({
        anthropic: { models: { exact: { id: "gpt-different", status: "deprecated" } } },
      });
    await refresh();
    expect(await listed("anthropic", "gpt-different")).toMatchObject({
      inputMicros: 5_000_000,
      listed: false,
    });
  } finally {
    await close();
  }
});

const name = "@pmdroid/paws-plugin-models-dev";
test("a fresh installation gets the packaged default on first use and honors removal, disablement and reinstall", async () => {
  const { db, close } = await tempStore();
  try {
    const { userId, workspace } = await workspaceWithRunners(db);
    const actor = { userId, workspaceId: workspace.id };
    const start = (off = false) => startInstalledPlugins({ store: db, folder: tmpdir(), off });
    await packagedPlugin("models-dev");
    const packed = await packPluginPackage(join(import.meta.dir, "../packages/plugin-models-dev"));
    const packages = createPluginPackages({
      store: db,
      registry: createFakeNpmRegistry().registry,
      clone: {
        version: async (id) => (id === name ? packed.manifest.version : null),
        pack: async () => packed.archive,
      },
    });
    const running = { ...(await start()), agentProviders: ownAgents() };
    const get = () => activeCatalog(db, running, packages);
    expect(await activeCatalog(db, await start(true), packages)).toBeUndefined();
    expect(await packages.list()).toHaveLength(0);
    expect((await get())?.definition.name).toBe("models-dev");
    expect((await packages.list()).map(({ manifest }) => manifest.package)).toEqual([name]);
    const set = (enabled: boolean, expectedRevision: number) =>
      db.transaction((q) =>
        setWorkspacePluginSwitchSteps(
          q,
          actor,
          { id: "model-catalog:models-dev", enabled, expectedRevision },
          NOW,
        ),
      );
    expect((await set(false, 0)).status).toBe(200);
    expect(await get()).toBeUndefined();
    expect((await set(true, 1)).status).toBe(200);
    expect((await get())?.definition.name).toBe("models-dev");
    await packages.remove(actor, name);
    await running.sync();
    expect(await get()).toBeUndefined();
    expect(await packages.list()).toHaveLength(0);
    expect(await packages.installOwn("model-catalog", "other")).toBe(false);
    await packages.installClone(actor, name);
    await running.sync();
    expect((await get())?.definition.name).toBe("models-dev");
    const incompatible = { ...packed.manifest, version: "9.9.9", apiVersion: 999 };
    const bytes = await Bun.file(
      join(import.meta.dir, "../packages/plugin-models-dev/dist/plugin.js"),
    ).bytes();
    await storePlugin(db, incompatible, bytes, Date.now() + 10_000);
    const restart = await start();
    expect(restart.starts.get(name)).toMatchObject([
      { version: "9.9.9", problem: expect.any(String) },
      { version: packed.manifest.version, problem: null },
    ]);
    expect((await activeCatalog(db, restart, packages))?.definition.implementationVersion).toBe(
      packed.manifest.version,
    );
  } finally {
    await close();
  }
}, 30_000);

test("upgrade keeps prior prices, offers installation and never invokes a legacy provider's direct reader", async () => {
  const { db, close } = await tempStore();
  try {
    await workspaceWithRunners(db);
    const rows = [
      {
        agent: "codex",
        model: "old",
        inputMicros: 12,
        outputMicros: 33,
        cachedReadMicros: 3,
        cachedWriteMicros: null,
      },
    ];
    await db.transaction((q) => saveModelsDevPricesSteps(q, rows, NOW));
    const packages = createPluginPackages({
      store: db,
      registry: createFakeNpmRegistry().registry,
    });
    expect((await packages.moved()).inUse.map((plugin) => plugin.package)).toContain(name);
    expect(await packages.installOwn("model-catalog", "models-dev")).toBe(false);
    let direct = 0;
    const legacy = {
      ...openai(),
      catalogProvider: undefined,
      async models() {
        direct++;
        return [];
      },
    };
    const prices = createModelPrices(db, { agents: ownAgents, providers: [legacy] });
    await prices.refresh();
    expect(direct).toBe(0);
    expect(await db.run(modelsDevPricesSteps)).toEqual([{ ...rows[0]!, fetchedAt: NOW }]);
    expect(await prices.unlisted()).toEqual(["openai"]);
  } finally {
    await close();
  }
});

test("the public feed address belongs to the catalog package alone", () => {
  const root = join(import.meta.dir, "..");
  const files = new Bun.Glob("{src,packages}/**/*.{ts,tsx,js}");
  const readers = [...files.scanSync({ cwd: root })]
    .filter((path) => !/\.test\.tsx?$|\/(node_modules|dist)\//.test(path))
    .filter((path) =>
      /models\.dev\/api\.json|MODELS_DEV_URL/.test(readFileSync(join(root, path), "utf8")),
    );
  expect(readers).toEqual(["packages/plugin-models-dev/src/index.ts"]);
});
