import { expect, test } from "bun:test";
import { tempStore } from "../../test/pglite";
import { createFakeGitReader } from "../closeout-spec";
import { useSettingsStore } from "../config";
import { readMirrorRepositoryConfig, parseRepositoryConfig } from "../repository-config";
import { pluginSettings } from "./plugin-inputs";
import {
  createPluginRegistry,
  definePlugin,
  resolvePluginInputs,
  checkPluginInputs,
} from "../plugins";

const definition = definePlugin({
  kind: "stage",
  name: "widgets",
  apiVersion: 1,
  implementationVersion: "1",
  needs: [],
  configuration: {
    schemaVersion: 1,
    defaults: { count: 1, options: { a: 1, b: 2 }, tags: ["original"], limit: 5 },
    repoOverrideKeys: ["options", "tags", "count"],
    secretSlots: [{ id: "login", credentialKind: "service" }],
  },
  configSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      count: { type: "integer", minimum: 1 },
      options: { type: "object" },
      tags: { type: "array" },
      limit: { type: "integer" },
    },
  },
});
const installations = [{ definition }];
const id = "stage:widgets";
const registry = createPluginRegistry(installations);

test("plugin inputs bind exact main and replace nested structures, leaving other sources intact", async () => {
  const [input] = resolvePluginInputs(
    registry,
    { [id]: { count: 2, tags: ["second"] } },
    {
      source: "trusted-main",
      commit: "abc",
      values: { [id]: { options: { b: 3 }, tags: ["last"] } },
    },
  );
  expect(input).toMatchObject({
    mainCommit: "abc",
    pluginId: id,
    values: { count: 2, limit: 5, tags: ["last"] },
    provenanceByKey: {
      count: "workspace",
      limit: "default",
      tags: "trusted-main",
      options: "trusted-main",
    },
  });
  expect(input!.values.options).toEqual({ b: 3 });
  expect(Object.isFrozen(input!.values.options)).toBe(true);
  const saved = JSON.parse(JSON.stringify([input]));
  await checkPluginInputs(registry, saved, async () => true);
  expect(Object.isFrozen(saved[0].values)).toBe(true);
  await expect(checkPluginInputs(registry, saved, async () => false)).rejects.toThrow(
    "grant unavailable",
  );
  for (const updated of [
    { implementationVersion: "2" },
    { configuration: { ...definition.configuration, schemaVersion: 2 } },
  ]) {
    await expect(
      checkPluginInputs(
        createPluginRegistry([{ definition: { ...definition, ...updated } }]),
        saved,
      ),
    ).rejects.toThrow("new attempt");
  }
  await expect(checkPluginInputs(registry, [{ ...input!, values: { count: 8 } }])).rejects.toThrow(
    "new attempt",
  );
});

test("untrusted, forbidden or malformed plugin settings cannot pass resolution or echo secrets", () => {
  const repo = (data: unknown, source = "trusted-main") =>
    resolvePluginInputs(registry, {}, { source, commit: "abc", values: { [id]: data } });
  expect(() => repo({}, "pr-head")).toThrow("trusted main");
  expect(() => repo({ limit: 1 })).toThrow("forbidden repository");
  expect(() => repo({ missing: "marker" })).toThrow("unknown setting");
  expect(() => repo({ count: -1 })).toThrow("invalid resolved");
  expect(() =>
    resolvePluginInputs(
      registry,
      { [id]: { count: -1 } },
      { source: "trusted-main", commit: "abc", values: { [id]: { count: 1 } } },
    ),
  ).toThrow("invalid workspace");
  expect(() => resolvePluginInputs(registry, { "agent-provider:widgets": {} })).toThrow(
    "namespace",
  );
  for (const key of [
    "command",
    "token",
    "login",
    "api_key",
    "packages",
    "pluginSystem",
    "permissions",
  ]) {
    expect(() => repo({ options: { [key]: "marker" } })).toThrow(
      new Error(id + " forbidden trusted-main settings"),
    );
  }
  expect(() => repo({ tags: ["sk-marker"] })).toThrow("forbidden");
  expect(resolvePluginInputs(createPluginRegistry([]), {})).toEqual([]);
});

test("admin revision races, trusted main admission and live credential checks", async () => {
  const { db, close } = await tempStore();
  const home = "/fake/settings-4192";
  let grant = true,
    enabled = false;
  const snapshot = await useSettingsStore(home, {
    async read() {
      return { experimental: { plugin_system: enabled } };
    },
    async update() {
      throw new Error("unused");
    },
  });
  const host = pluginSettings(db, home, async () => "team", {
    installations,
    async granted(item, plugin, slot, kind) {
      expect([item, plugin, slot, kind]).toEqual(["task", id, "login", "service"]);
      return grant;
    },
  });
  try {
    const file = await readMirrorRepositoryConfig(
      "sample",
      createFakeGitReader({
        ".agents/paws.yaml": "version: 1\nplugins:\n  stage:widgets:\n    count: 4\n",
      }),
    );
    expect(await host.prepare(file)).toBeUndefined();
    await expect(host.update("admin", 0, {})).rejects.toThrow("unavailable");
    enabled = true;
    await snapshot.refresh();
    await expect(host.update("member", 0, {})).rejects.toThrow("unavailable");
    await expect(host.read("member")).rejects.toThrow("unavailable");
    const race = (revision: number) =>
      Promise.allSettled(
        [2, 3].map((count) => host.update("admin", revision, { [id]: { count } })),
      );
    for (const revision of [0, 1]) {
      const results = await race(revision);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(results.find((r) => r.status === "rejected")?.reason.message).toContain(
        "revision conflict",
      );
    }
    const other = pluginSettings(db, home, async () => "another", { installations });
    expect(await other.read("admin")).toEqual({ revision: 0, values: {} });
    expect((await other.prepare())?.[0]?.values.count).toBe(1);
    const saved = await host.prepare(file);
    expect(saved?.[0]?.values.count).toBe(4);
    expect(saved?.[0]?.mainCommit).toBe(file.mainCommit);
    await host.update("admin", 2, { [id]: { count: 8 } });
    expect((await host.prepare(parseRepositoryConfig("version: 1")))?.[0]?.values.count).toBe(8);
    await host.launch("task", saved);
    grant = false;
    await expect(host.launch("task", saved)).rejects.toThrow("grant unavailable");
    const bad = await readMirrorRepositoryConfig(
      "sample",
      createFakeGitReader({
        ".agents/paws.yaml": "version: 1\nplugins:\n  stage:widgets:\n    login: marker\n",
      }),
    );
    expect(JSON.stringify(bad)).not.toContain("marker");
    await expect(host.prepare(bad)).rejects.toThrow("forbidden");
    enabled = false;
    await snapshot.refresh();
    await expect(host.launch("task", saved)).rejects.toThrow("disabled");
  } finally {
    snapshot.release();
    await close();
  }
}, 60000);
