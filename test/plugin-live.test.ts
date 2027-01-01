import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deletePluginPackageSteps,
  insertPluginPackageSteps,
  postgresDb,
  type InferenceCatalogue,
} from "../src/db";
import { providerRouteSteps } from "../src/db/inference-route";
import { liveAgents, startInstalledPlugins } from "../src/plugin-packages";
import { TEST_AGENTS, TEST_SIGN_INS } from "./agent-facts";
import { inferenceModels, TEST_INFERENCE } from "./inference-catalogue";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

const NOW = Date.UTC(2026, 11, 29);
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  delete (globalThis as { pluginOffline?: boolean }).pluginOffline;
});

const provider = (id: string, before = "") => `
  import { fakeInferenceProvider } from "${import.meta.resolve("../src/plugins/fake-inference-provider")}";
  ${before}
  export default () => {
    const provider = fakeInferenceProvider();
    return { ...provider, definition: {
      ...provider.definition, name: "${id}", implementationVersion: "1.0.0",
    } };
  };`;

async function fixture() {
  const { db, close } = await tempStore();
  const folder = mkdtempSync(join(tmpdir(), "paws-plugin-live-"));
  cleanups.push(close, () => rmSync(folder, { recursive: true, force: true }));
  const atWork = new Set<string>();
  const add = async (name: string, id: string, code = provider(id)) => {
    const sha256 = createHash("sha256").update(code).digest("hex");
    const about = { package: name, version: "1.0.0", kind: "inference-provider", sha256 } as const;
    const manifest = { format: 1, id, label: id, apiVersion: 1, needs: [], entry: "plugin.js" };
    await db.run((q) =>
      insertPluginPackageSteps(q, {
        ...{ ...about, pluginId: id, manifest: { ...about, ...manifest } },
        ...{ integrity: "sha512-test", code: new TextEncoder().encode(code) },
        ...{ installedBy: "owner", installedAt: NOW },
      }),
    );
  };
  const remove = (name: string) => db.run((q) => deletePluginPackageSteps(q, name));
  const installed = await startInstalledPlugins({
    ...{ store: db, folder, off: false },
    busy: async ({ pluginId }) => atWork.has(pluginId),
  });
  const agents = liveAgents(installed);
  const names = (list: readonly { definition: { name: string } }[]) =>
    list.map(({ definition }) => definition.name);
  return {
    ...{ db, add, remove, installed, agents, atWork },
    running: () => names(agents.providers),
    forNewWork: () => names(agents.providersForNewWork()),
  };
}

test("a plugin starts and stops in the running Paws, and a removed one ends its work first", async () => {
  const { add, remove, installed, agents, atWork, running, forNewWork } = await fixture();
  installed.onChange(agents.refresh);
  await add("@acme/north", "north");
  expect(await installed.sync()).toBe(true);
  expect(running()).toEqual(["north"]);
  expect(await installed.sync()).toBe(false);

  atWork.add("north");
  await remove("@acme/north");
  await add("@other/north", "north");
  expect(await installed.sync()).toBe(true);
  expect([running(), forNewWork()]).toEqual([["north"], []]);
  expect(installed.starts.get("@other/north")).toBeUndefined();

  atWork.clear();
  expect(await installed.sync()).toBe(true);
  expect(forNewWork()).toEqual(["north"]);
  expect(installed.starts.has("@acme/north")).toBe(false);
  await remove("@other/north");
  await installed.sync();
  expect(running()).toEqual([]);
});

test("every part of Paws hears of a change, also after an error or when it listens late", async () => {
  const { add, installed, agents, running } = await fixture();
  await add("@acme/north", "north");
  await installed.sync();
  expect(running()).toEqual([]);
  let broken = true;
  let told = 0;
  installed.onChange(() => {
    if (broken) throw new Error("no connection");
  });
  installed.onChange(() => told++);
  installed.onChange(agents.refresh);
  await installed.sync();
  expect([running(), told]).toEqual([["north"], 1]);
  broken = false;
  await installed.sync();
  await installed.sync();
  expect(told).toBe(2);
});

test("a plugin that couldn't start is tried again when an admin changes the plugins", async () => {
  const { add, installed, agents, running } = await fixture();
  installed.onChange(agents.refresh);
  const state = globalThis as { pluginOffline?: boolean };
  state.pluginOffline = true;
  const check = 'if (globalThis.pluginOffline) throw new Error("offline");';
  await add("@acme/north", "north", provider("north").replace("return {", `${check} return {`));
  await installed.sync();
  state.pluginOffline = false;
  await installed.sync();
  expect(running()).toEqual([]);
  await installed.sync("failed");
  expect(running()).toEqual(["north"]);
  expect(installed.starts.get("@acme/north")).toHaveLength(1);
});

test("a provider plugin without the plan login of its agent doesn't start", async () => {
  const { add, installed } = await fixture();
  const name = "@pmdroid/paws-plugin-anthropic";
  await add(name, "anthropic");
  await installed.sync();
  expect(installed.starts.get(name)?.[0]?.problem).toBe(
    "This version has no login for Claude. Install the version that was made for this Paws.",
  );
});

test("a turn that was assigned before its provider was removed still gets the provider's address", async () => {
  const { db } = await fixture();
  await seed(db, inferenceModels("north", { model: "maker/one" }));
  const isNorth = ({ name }: InferenceCatalogue["providers"][number]) => name === "north";
  const removed = postgresDb(db.orm, TEST_AGENTS, undefined, TEST_SIGN_INS, undefined, {
    agent: TEST_INFERENCE.agent,
    providers: TEST_INFERENCE.providers.filter((entry) => !isNorth(entry)),
    leaving: TEST_INFERENCE.providers.filter(isNorth),
  });
  const use = { agent: "codex", provider: "north", model: "maker/one" };
  const route = (assigned: boolean) =>
    removed.run((q) => providerRouteSteps(q, "workspace", use, "implementer", assigned));
  expect(await route(true)).toMatchObject({ route: { baseUrl: "https://north.example/api/v1" } });
  expect(await route(false)).toHaveProperty("problem");
});
