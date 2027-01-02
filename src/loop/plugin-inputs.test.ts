import { expect, test } from "bun:test";
import { createGoogleAiPlanPlugin } from "../../test/plugin-sources";
import { savePluginValues } from "../../test/plugin-values";
import { tempStore } from "../../test/pglite";
import { createFakeGitReader } from "../closeout-spec";
import { pluginSettingsRowSteps } from "../plugin-settings";
import { readMirrorRepositoryConfig, parseRepositoryConfig } from "../repository-config";
import { pluginSettings } from "./plugin-inputs";
import {
  createPluginRegistry,
  definePlugin,
  resolvePluginInputs,
  checkPluginInputs,
  PluginSettingsChanged,
  type PluginDefinition,
} from "../plugins";

const definition = definePlugin({
  kind: "agent-provider",
  name: "widgets",
  apiVersion: 1,
  implementationVersion: "1",
  needs: [],
  settings: {
    schemaVersion: 1,
    scope: "workspace",
    schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        count: { type: "integer", minimum: 1 },
        options: { type: "object" },
        tags: { type: "array" },
        limit: { type: "integer" },
      },
    },
    defaults: { count: 1, options: { a: 1, b: 2 }, tags: ["original"], limit: 5 },
    repoOverrideKeys: ["options", "tags", "count"],
    secrets: [{ id: "login", credentialKind: "service", label: "Login" }],
  },
});
const installations = [{ definition }];
const id = "agent-provider:widgets";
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
    { settings: { ...definition.settings, schemaVersion: 2 } },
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
  expect(() => resolvePluginInputs(registry, { "stage:widgets": {} })).toThrow("isn't installed");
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
  let grant = true;
  const host = pluginSettings(db, async () => "team", {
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
        ".agents/paws.yaml":
          "version: 1\nplugin_settings:\n  agent-provider:widgets:\n    count: 4\n",
      }),
    );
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
      expect(results.find((r) => r.status === "rejected")?.reason).toBeInstanceOf(
        PluginSettingsChanged,
      );
    }
    const other = pluginSettings(db, async () => "another", { installations });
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
        ".agents/paws.yaml":
          "version: 1\nplugin_settings:\n  agent-provider:widgets:\n    login: marker\n",
      }),
    );
    expect(JSON.stringify(bad)).not.toContain("marker");
    await expect(host.prepare(bad)).rejects.toThrow("forbidden");
  } finally {
    await close();
  }
}, 60000);

const agent = definePlugin({
  kind: "agent-provider",
  name: "sample",
  apiVersion: 1,
  implementationVersion: "1.0.0",
  needs: [],
  settings: {
    schemaVersion: 1,
    scope: "workspace",
    schema: {
      type: "object",
      properties: { mode: { type: "string" }, restricted: { type: "string" } },
      required: ["mode"],
    },
    repoOverrideKeys: ["mode"],
  },
});
const agentId = "agent-provider:sample";

test("a run goes on after the package of a tracker with settings is gone or updated", async () => {
  const { db, close } = await tempStore();
  const tracker = (implementationVersion: string) => ({
    definition: definePlugin({
      ...{ kind: "issue-provider", name: "tracker", apiVersion: 1, implementationVersion },
      needs: [],
      settings: {
        schemaVersion: 1,
        scope: "workspace",
        schema: { type: "object", properties: { label: { type: "string" } } },
        defaults: { label: "paws" },
      },
    }),
  });
  const settings = (trackers: { definition: PluginDefinition }[]) =>
    pluginSettings(db, async () => "team", {
      installations: [...installations, ...trackers],
      granted: async () => true,
    });
  try {
    const inputs = await settings([tracker("1")]).prepare();
    expect(inputs?.map(({ pluginId }) => pluginId)).toEqual([id]);
    const earlier = [...inputs!, ...resolvePluginInputs(createPluginRegistry([tracker("1")]), {})];
    expect(earlier).toHaveLength(2);
    for (const trackers of [[], [tracker("2")]])
      expect(await settings(trackers).launch("task", earlier)).toEqual(earlier);
  } finally {
    await close();
  }
});

test.each(["extension", "exporter", "issue-provider", "stage", "language"] as const)(
  "work starts with an installed %s, never set up, half set up or without its secret",
  async (kind) => {
    const { db, close } = await tempStore();
    const other = {
      definition: definePlugin({
        ...{ kind, name: "other", apiVersion: 1, implementationVersion: "1", needs: [] },
        settings: {
          schemaVersion: 1,
          scope: "workspace",
          schema: {
            type: "object",
            properties: { team: { type: "string" }, area: { type: "string" } },
            required: ["team", "area"],
          },
          repoOverrideKeys: ["team"],
          secrets: [{ id: "login", credentialKind: "service", label: "Login" }],
        },
      } as Parameters<typeof definePlugin>[0]),
    };
    const file = await readMirrorRepositoryConfig(
      "sample",
      createFakeGitReader({
        ".agents/paws.yaml": `version: 1\nplugin_settings:\n  ${kind}:other:\n    team: red\n`,
      }),
    );
    const settings = pluginSettings(db, async () => "team", {
      installations: [{ definition: agent }, other],
    });
    try {
      const starts = async () => {
        for (const config of [undefined, file]) {
          const inputs = await settings.prepare(config, "sample");
          expect(inputs?.map(({ pluginId }) => pluginId)).toEqual([agentId]);
          expect(await settings.launch("task", inputs, "sample")).toEqual(inputs);
        }
      };
      await settings.update("admin", agentId, 0, { mode: "saved" });
      await starts();
      await savePluginValues(db, other.definition, "team", { team: "blue" });
      await starts();
      await savePluginValues(db, other.definition, "team", { team: "blue", area: "eu" });
      await starts();
      const earlier = resolvePluginInputs(createPluginRegistry([other]), {
        [`${kind}:other`]: { team: "blue", area: "eu" },
      });
      expect(await settings.launch("task", earlier, "sample")).toEqual(earlier);
    } finally {
      await close();
    }
  },
);

test("each plugin's settings have a revision of their own, also with an installed agent", async () => {
  const { db, close } = await tempStore();
  const host = pluginSettings(db, async () => "team", {
    installations: [...installations, { definition: agent }],
    granted: async () => true,
  });
  try {
    await host.update("admin", id, 0, { count: 2 });
    await host.update("admin", agentId, 0, { mode: "saved" });
    const both = await host.prepare(undefined, "sample");
    expect(both?.map((i) => i.pluginId)).toEqual([agentId]);
    await host.launch("task", both, "sample");
    expect((await host.prepare())?.map((i) => i.pluginId)).toEqual([id, agentId]);
  } finally {
    await close();
  }
});

test("an unrelated agent cannot hold admission or invalidate a saved run", async () => {
  const { db, close } = await tempStore();
  const settings = (
    installed: boolean,
    implementationVersion = "1.0.0",
    change: Partial<PluginDefinition> = {},
  ) =>
    pluginSettings(db, async () => "team", {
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
        ".agents/paws.yaml": `version: 1\nplugin_settings:\n  ${agentId}:\n    ${key}: updated\n`,
      }),
    );
  try {
    const host = settings(true);
    expect(await host.prepare(undefined, null)).toBeUndefined();
    expect(await host.prepare(undefined, "claude")).toBeUndefined();
    await expect(host.prepare(undefined, "sample")).rejects.toThrow("invalid workspace");
    await host.update("admin", agentId, 0, { mode: "saved" });
    const allowed = await file("mode");
    const selected = await host.prepare(allowed, "sample");
    expect(selected?.find((i) => i.pluginId === agentId)).toMatchObject({
      values: { mode: "updated" },
      mainCommit: allowed.mainCommit,
    });
    await host.launch("task", selected);
    expect(await host.prepare(allowed, "claude")).toBeUndefined();
    await expect(host.prepare(await file("restricted"), null)).rejects.toThrow("forbidden");
    await expect(host.prepare(await file("restricted"), "claude")).rejects.toThrow("forbidden");
    const removed = settings(false);
    expect(await removed.prepare(undefined, "claude")).toBeUndefined();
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
      {
        settings: {
          ...agent.settings,
          schema: { ...agent.settings.schema, required: ["mode", "region"] },
        },
      },
      { settings: undefined },
    ])
      // Why: A plugin from a file can change its settings without a new version.
      for (const version of ["3.0.0", "1.0.0"]) {
        const strict = settings(true, version, change);
        await expect(strict.launch("task", stored, "sample")).rejects.toThrow(
          "can't use its saved settings",
        );
        expect(await strict.launch("task", stored, "sample", true)).toBe(stored);
      }
    const { schema } = agent.settings;
    const roomier = {
      ...schema,
      properties: { ...schema.properties, area: { type: "string" } },
      required: ["area"],
    };
    const rebuilt = settings(true, "1.0.0", {
      settings: { ...agent.settings, schema: roomier, defaults: { area: "eu" } },
    });
    expect(await rebuilt.launch("task", stored, "sample", true)).toBe(stored);
    expect((await rebuilt.launch("task", stored, "sample"))?.[0]).toMatchObject({
      implementationVersion: "1.0.0",
      values: { mode: "updated", area: "eu" },
    });
    const tampered = [{ ...stored[0]!, values: { mode: "other" } }];
    for (const working of [false, true])
      await expect(rebuilt.launch("task", tampered, "sample", working)).rejects.toThrow(
        "new attempt",
      );
    await expect(removed.prepare(allowed, null)).rejects.toThrow("isn't installed");
  } finally {
    await close();
  }
});

test("a repository's bad key is refused the same before and after the workspace's setup", async () => {
  const { db, close } = await tempStore();
  const extension = definePlugin({
    ...agent,
    kind: "extension",
    name: "other",
    settings: {
      ...agent.settings,
      schema: { ...agent.settings.schema, required: ["mode", "restricted"] },
    },
  });
  const host = pluginSettings(db, async () => "team", {
    installations: [{ definition: agent }, { definition: extension }],
  });
  const file = (plugin: string, key: string) =>
    readMirrorRepositoryConfig(
      "sample",
      createFakeGitReader({
        ".agents/paws.yaml": `version: 1\nplugin_settings:\n  ${plugin}:\n    ${key}: red\n`,
      }),
    );
  const everyone = [null, "claude", "sample"];
  const refuses = async () => {
    for (const plugin of ["extension:other", agentId])
      for (const chosen of everyone) {
        await expect(host.prepare(await file(plugin, "restricted"), chosen)).rejects.toThrow(
          `${plugin} forbidden repository override "restricted"`,
        );
        await expect(host.prepare(await file(plugin, "typo"), chosen)).rejects.toThrow(
          `${plugin} unknown setting "typo"`,
        );
      }
    for (const chosen of everyone)
      await expect(host.prepare(await file("extension:gone", "mode"), chosen)).rejects.toThrow(
        "extension:gone isn't installed",
      );
  };
  try {
    await refuses();
    for (const plugin of ["extension:other", agentId])
      expect(await host.prepare(await file(plugin, "mode"), null)).toBeUndefined();
    // Why: The repository's value is allowed, but only an admin can finish the chosen agent.
    await expect(host.prepare(await file(agentId, "mode"), "sample")).rejects.toThrow(
      "invalid workspace configuration",
    );
    await savePluginValues(db, extension, "team", { mode: "blue" });
    await refuses();
    await savePluginValues(db, extension, "team", { mode: "blue", restricted: "eu" });
    await savePluginValues(db, agent, "team", { mode: "blue" });
    await refuses();
  } finally {
    await close();
  }
});

test("a value a VM provider no longer declares is not shown and survives a save", async () => {
  const { db, close } = await tempStore();
  const cloud = definePlugin({
    ...agent,
    kind: "vm-provider",
    name: "cloud",
    vm: { label: "Cloud" },
    settings: {
      schemaVersion: 1,
      scope: "workspace",
      schema: { type: "object", properties: { mode: { type: "string" } } },
      repoOverrideKeys: ["mode"],
      secrets: [{ id: "token", credentialKind: "api-token", label: "Key" }],
    },
  });
  const own = "vm-provider:cloud";
  const host = pluginSettings(db, async () => "team", {
    installations: [{ definition: cloud }],
  });
  try {
    await savePluginValues(db, cloud, "team", { retired: "x" });
    const { revision, values } = (await host.read("admin"))[own]!;
    expect(values).toEqual({});
    await expect(host.update("admin", own, revision, { retired: "y" })).rejects.toThrow(
      "unknown setting",
    );
    await host.update("admin", own, revision, { mode: "fast" });
    expect((await host.read("admin"))[own]!.values).toEqual({ mode: "fast" });
    expect(await host.prepare()).toBeUndefined();
    const row = await db.run((q) => pluginSettingsRowSteps(q, own, "team"));
    expect(row.values).toEqual({ retired: "x", mode: "fast" });
  } finally {
    await close();
  }
});

test("every run stores the settings of an installed inference provider, because any agent can use its sign-in", async () => {
  const { db, close } = await tempStore();
  const { definition: provider } = createGoogleAiPlanPlugin();
  const plugin = "inference-provider:google-ai-plan";
  const settings = (installed: boolean, workspace: string | null = "team") =>
    pluginSettings(db, async () => workspace, {
      installations: installed ? [{ definition: provider }, { definition: agent }] : [],
    });
  const read = (yaml: string) =>
    readMirrorRepositoryConfig(
      "sample",
      createFakeGitReader({ ".agents/paws.yaml": `version: 1\n${yaml}\n` }),
    );
  const file = (value: unknown) =>
    read(`plugin_settings: { "${plugin}": { googleAiPlan: ${String(value)} } }`);
  const plain = await read("description: x");
  try {
    const host = settings(true);
    const used = async (config: Awaited<ReturnType<typeof read>>, chosen: string) => {
      const inputs = await host.prepare(config, chosen);
      expect(inputs?.map((input) => input.pluginId)).toEqual([plugin]);
      await host.launch("task", inputs, chosen);
      const { values, provenanceByKey } = inputs![0]!;
      return [values["googleAiPlan"], provenanceByKey["googleAiPlan"]];
    };
    for (const chosen of ["opencode", "claude"]) {
      expect(await used(plain, chosen)).toEqual([true, "default"]);
      for (const value of [true, false])
        expect(await used(await file(value), chosen)).toEqual([value, "trusted-main"]);
      await expect(host.prepare(await file("maybe"), chosen)).rejects.toThrow("invalid");
    }
    const local = await settings(true, null).prepare(await file(false), "claude");
    expect(local?.[0]?.values).toEqual({ googleAiPlan: false });
    await host.update("admin", plugin, 0, { googleAiPlan: false });
    expect(await used(plain, "claude")).toEqual([false, "workspace"]);
    expect(await used(await file(true), "claude")).toEqual([true, "trusted-main"]);
    const removed = settings(false);
    expect(await removed.prepare(plain, "claude")).toBeUndefined();
    await expect(removed.prepare(await file(false), "claude")).rejects.toThrow("isn't installed");
  } finally {
    await close();
  }
});
