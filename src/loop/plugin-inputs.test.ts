import { expect, test } from "bun:test";
import { savePluginValues } from "../../test/plugin-values";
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
  type PluginDefinition,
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
    await expect(host.update("admin", id, 0, {})).rejects.toThrow("unavailable");
    enabled = true;
    await snapshot.refresh();
    await expect(host.update("member", id, 0, {})).rejects.toThrow("unavailable");
    await expect(host.read("member")).rejects.toThrow("unavailable");
    const race = (revision: number) =>
      Promise.allSettled(
        [2, 3]
          .map((n) => n + 2 * revision)
          .map((count) => host.update("admin", id, revision, { count })),
      );
    for (const revision of [0, 1]) {
      const results = await race(revision);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(results.find((r) => r.status === "rejected")?.reason.message).toContain(
        "revision conflict",
      );
    }
    const other = pluginSettings(db, home, async () => "another", { installations });
    expect(await other.read("admin")).toEqual({ [id]: { revision: 0, values: {} } });
    expect((await other.prepare())?.[0]?.values.count).toBe(1);
    const saved = await host.prepare(file);
    expect(saved?.[0]?.values.count).toBe(4);
    expect(saved?.[0]?.mainCommit).toBe(file.mainCommit);
    await host.update("admin", id, 2, { count: 8 });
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

const agent = definePlugin({
  kind: "agent-provider",
  name: "sample",
  apiVersion: 1,
  implementationVersion: "1.0.0",
  needs: [],
  configuration: { schemaVersion: 1, repoOverrideKeys: ["mode"] },
  configSchema: {
    type: "object",
    properties: { mode: { type: "string" }, restricted: { type: "string" } },
    required: ["mode"],
  },
});
const agentId = "agent-provider:sample";

test("a run goes on after the package of a tracker with settings is gone or updated", async () => {
  const { db, close } = await tempStore();
  const home = "/fake/settings-tracker";
  const snapshot = await useSettingsStore(home, {
    async read() {
      return { experimental: { plugin_system: true } };
    },
    async update() {
      throw new Error("unused");
    },
  });
  const tracker = (implementationVersion: string) => ({
    definition: definePlugin({
      ...{ kind: "issue-provider", name: "tracker", apiVersion: 1, implementationVersion },
      ...{
        needs: [],
        configuration: { schemaVersion: 1, defaults: { label: "paws" }, repoOverrideKeys: [] },
      },
      configSchema: { type: "object", properties: { label: { type: "string" } } },
    }),
  });
  const settings = (trackers: { definition: PluginDefinition }[]) =>
    pluginSettings(db, home, async () => "team", {
      installations: [...installations, ...trackers],
      granted: async () => true,
    });
  try {
    const inputs = await settings([tracker("1")]).prepare();
    expect(inputs?.map(({ pluginId }) => pluginId)).toEqual([id, "issue-provider:tracker"]);
    for (const trackers of [[], [tracker("2")]])
      expect(await settings(trackers).launch("task", inputs)).toEqual(inputs);
  } finally {
    snapshot.release();
    await close();
  }
});

test("without the switch an installed agent keeps its settings and every other plugin stays off", async () => {
  const { db, close } = await tempStore();
  const home = "/fake/settings-agents-only";
  let enabled = true;
  const snapshot = await useSettingsStore(home, {
    async read() {
      return { experimental: { plugin_system: enabled } };
    },
    async update() {
      throw new Error("unused");
    },
  });
  const settings = (installed = [...installations, { definition: agent }], agentsOnly = false) =>
    pluginSettings(db, home, async () => "team", {
      installations: installed,
      agentsOnly,
      granted: async () => true,
    });
  try {
    const host = settings();
    // Why: Each plugin has its own revision, so saving one never makes another's form stale.
    await host.update("admin", id, 0, { count: 2 });
    await host.update("admin", agentId, 0, { mode: "saved" });
    const both = await host.prepare(undefined, "sample");
    expect(both?.map((i) => i.pluginId)).toEqual([id, agentId]);
    const file = await readMirrorRepositoryConfig(
      "sample",
      createFakeGitReader({
        ".agents/paws.yaml": `version: 1\nplugins:\n  ${id}:\n    limit: 1\n  agent-provider:gone:\n    mode: x\n  ${agentId}:\n    mode: updated\n`,
      }),
    );
    // Why: Turning the switch on needs a restart, so a Paws that started without it runs agents only.
    expect((await settings(undefined, true).prepare(file, "sample"))?.length).toBe(1);
    enabled = false;
    await snapshot.refresh();
    const only = await host.prepare(file, "sample");
    expect(only).toMatchObject([{ pluginId: agentId, values: { mode: "updated" } }]);
    await host.launch("task", only);
    await expect(host.launch("task", both)).rejects.toThrow("disabled");
    expect(await host.prepare(file, "claude")).toBeUndefined();
    const wrong = await readMirrorRepositoryConfig(
      "sample",
      createFakeGitReader({
        ".agents/paws.yaml": `version: 1\nplugins:\n  ${agentId}:\n    unknown: x\n`,
      }),
    );
    // Why: A wrong setting of an agent that isn't chosen must not stop the work of the chosen one.
    for (const chosen of [null, "claude"])
      expect(await host.prepare(wrong, chosen)).toBeUndefined();
    await expect(host.prepare(wrong, "sample")).rejects.toThrow("unknown setting");
    expect(await settings(installations).prepare(file, null)).toBeUndefined();
    await expect(host.read("admin")).rejects.toThrow("unavailable");
  } finally {
    snapshot.release();
    await close();
  }
});

test("an unrelated agent cannot hold admission or invalidate a saved run", async () => {
  const { db, close } = await tempStore();
  const home = "/fake/settings-agent-selection";
  const snapshot = await useSettingsStore(home, {
    async read() {
      return { experimental: { plugin_system: true } };
    },
    async update() {
      throw new Error("unused");
    },
  });
  const settings = (
    installed: boolean,
    implementationVersion = "1.0.0",
    change: Partial<PluginDefinition> = {},
  ) =>
    pluginSettings(db, home, async () => "team", {
      installations: [
        ...installations,
        ...(installed
          ? [
              {
                definition: {
                  ...agent,
                  implementationVersion,
                  ...change,
                },
              },
            ]
          : []),
      ],
      granted: async () => true,
    });
  const file = (key: string) =>
    readMirrorRepositoryConfig(
      "sample",
      createFakeGitReader({
        ".agents/paws.yaml": `version: 1\nplugins:\n  ${agentId}:\n    ${key}: updated\n`,
      }),
    );
  try {
    const host = settings(true);
    const preflight = await host.prepare(undefined, null);
    expect(preflight?.map((i) => i.pluginId)).toEqual([id]);
    const builtin = await host.prepare(undefined, "claude");
    expect(builtin?.map((i) => i.pluginId)).toEqual([id]);
    await expect(host.prepare(undefined, "sample")).rejects.toThrow("invalid workspace");
    await host.update("admin", agentId, 0, { mode: "saved" });
    const allowed = await file("mode");
    const selected = await host.prepare(allowed, "sample");
    expect(selected?.find((i) => i.pluginId === agentId)).toMatchObject({
      values: { mode: "updated" },
      mainCommit: allowed.mainCommit,
    });
    await host.launch("task", selected);
    expect(await host.prepare(allowed, "claude")).toEqual(builtin);
    await expect(host.prepare(await file("restricted"), null)).rejects.toThrow("forbidden");
    await expect(host.prepare(await file("restricted"), "claude")).rejects.toThrow("forbidden");
    const removed = settings(false);
    expect(await removed.prepare(undefined, "claude")).toEqual(builtin);
    await removed.launch("task", builtin);
    // Why: A run reads its settings back from the database, so only what was saved can count.
    const stored = JSON.parse(JSON.stringify(selected)) as NonNullable<typeof selected>;
    for (const chosen of [undefined, "sample"])
      for (const working of [false, true])
        await expect(removed.launch("task", stored, chosen, working)).rejects.toThrow(
          "new attempt",
        );
    expect(await host.launch("task", stored, "sample")).toBe(stored);
    const updated = settings(true, "2.0.0");
    expect(await updated.launch("task", stored, "sample")).toMatchObject([
      selected![0]!,
      {
        pluginId: agentId,
        implementationVersion: "2.0.0",
        values: { mode: "updated" },
        provenanceByKey: { mode: "trusted-main" },
        mainCommit: allowed.mainCommit,
      },
    ]);
    expect(await updated.launch("task", stored, "sample", true)).toBe(stored);
    // Why: Another agent that was chosen earlier no longer matters. Any other changed plugin needs a new attempt.
    for (const changed of [updated, removed])
      expect(await changed.launch("task", stored, "claude")).toBe(stored);
    await expect(updated.launch("task", stored)).rejects.toThrow("new attempt");
    for (const change of [
      { configSchema: { ...agent.configSchema, required: ["mode", "region"] } },
      { configuration: undefined },
    ])
      // Why: A plugin from a file can change its settings without a new version.
      for (const version of ["3.0.0", "1.0.0"]) {
        const strict = settings(true, version, change);
        await expect(strict.launch("task", stored, "sample")).rejects.toThrow(
          "can't use its saved settings",
        );
        expect(await strict.launch("task", stored, "sample", true)).toBe(stored);
      }
    const roomier = {
      ...agent.configSchema,
      properties: { ...agent.configSchema.properties, area: { type: "string" } },
      required: ["area"],
    };
    const rebuilt = settings(true, "1.0.0", {
      configSchema: roomier,
      configuration: { ...agent.configuration!, defaults: { area: "eu" } },
    });
    expect(await rebuilt.launch("task", stored, "sample", true)).toBe(stored);
    expect((await rebuilt.launch("task", stored, "sample"))?.[1]).toMatchObject({
      implementationVersion: "1.0.0",
      values: { mode: "updated", area: "eu" },
    });
    const tampered = [stored[0]!, { ...stored[1]!, values: { mode: "other" } }];
    for (const working of [false, true])
      await expect(rebuilt.launch("task", tampered, "sample", working)).rejects.toThrow(
        "new attempt",
      );
    await expect(removed.prepare(allowed, null)).rejects.toThrow("Unknown plugin");
  } finally {
    snapshot.release();
    await close();
  }
});

test("what a plugin declares only for its VMs stays out of runs and survives a save of the rest", async () => {
  const { db, close } = await tempStore();
  const home = "/fake/settings-vm-values";
  const snapshot = await useSettingsStore(home, {
    async read() {
      return { experimental: { plugin_system: true } };
    },
    async update() {
      throw new Error("unused");
    },
  });
  const cloud = definePlugin({
    ...agent,
    kind: "vm-provider",
    name: "cloud",
    configuration: { schemaVersion: 1, repoOverrideKeys: [] },
    configSchema: { type: "object", properties: { mode: { type: "string" } } },
    vm: {
      label: "Cloud",
      secret: { name: "cloud", label: "Key" },
      settings: {
        scope: "workspace",
        restartRequired: false,
        fields: [{ id: "zone", type: "text", label: "Zone" }],
      },
    },
  });
  const own = "vm-provider:cloud";
  const host = pluginSettings(db, home, async () => "team", {
    installations: [{ definition: cloud }],
  });
  try {
    // Why: `retired` is a VM setting that an update of the plugin dropped.
    await savePluginValues(db, cloud, "team", { zone: "north", retired: "x" });
    const { revision, values } = (await host.read("admin"))[own]!;
    expect(values).toEqual({});
    expect((await host.prepare())?.[0]?.values).toEqual({});
    await expect(host.update("admin", own, revision, { zone: "south" })).rejects.toThrow(
      "unknown setting",
    );
    await host.update("admin", own, revision, { mode: "fast" });
    expect((await host.prepare())?.[0]?.values).toEqual({ mode: "fast" });
    expect(await host.stored(own)).toEqual({ zone: "north", retired: "x", mode: "fast" });
  } finally {
    snapshot.release();
    await close();
  }
});
