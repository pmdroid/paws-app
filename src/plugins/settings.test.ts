import { expect, test } from "bun:test";
import { z } from "zod";
import {
  createFakeSettingsPlugin,
  createPluginRegistry,
  definePlugin,
  PLUGIN_API_VERSION,
  PluginNotSetUp,
  resolvePluginInputs,
  runSettingsOf,
  settingNames,
  settingsPart,
  vmKeyOf,
  type PluginDefinition,
  type PluginSettingsDeclaration,
} from ".";
import { pluginSettings } from "./settings-schema";

const base = {
  kind: "agent-provider",
  name: "sample",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "1.0.0",
  needs: [],
} as const;
const schema = {
  type: "object",
  additionalProperties: false,
  properties: { model: { type: "string" }, effort: { type: "string" } },
} as const;
const settings = {
  schemaVersion: 1,
  scope: "workspace",
  schema,
  defaults: { model: "small" },
  repoOverrideKeys: ["effort"],
  secrets: [{ id: "access", credentialKind: "api-key", label: "Access key" }],
  fields: [{ id: "model", label: "Model" }],
} as const satisfies PluginSettingsDeclaration;
const plugin = definePlugin({ ...base, settings });
function inputs(definition: PluginDefinition) {
  return resolvePluginInputs(
    createPluginRegistry([{ definition }]),
    { "agent-provider:sample": { model: "large" } },
    {
      commit: "a".repeat(40),
      source: "trusted-main",
      values: { "agent-provider:sample": { effort: "high" } },
    },
  );
}

test("a run gets the defaults, the saved values and what the repository may change", () => {
  expect(inputs(plugin)[0]?.values).toEqual({ model: "large", effort: "high" });
});

test("only a check may use configSchema", () => {
  for (const definition of [base, plugin])
    expect(() =>
      createPluginRegistry([{ definition: { ...definition, configSchema: schema } }]),
    ).toThrow(
      `Plugin "sample" declares its settings in "configSchema". Declare them in "settings".`,
    );
  // Why: A check uses `configSchema` for something else than its settings.
  expect(() =>
    createPluginRegistry([{ definition: { ...base, kind: "stage", configSchema: schema } }]),
  ).not.toThrow();
});

test("a VM provider's own key and settings stay out of runs", () => {
  const vm = { label: "Sample" };
  const secrets = [
    { id: "token", credentialKind: "api-token", label: "Sample key" },
    { id: "access", credentialKind: "api-key", label: "Access key" },
  ];
  const own = definePlugin({
    ...base,
    kind: "vm-provider",
    vm,
    settings: { schemaVersion: 1, scope: "workspace", schema, secrets },
  });
  expect(runSettingsOf(own)).toBeNull();
  const shared = { ...own, settings: { ...own.settings!, repoOverrideKeys: ["effort"] } };
  const required = { ...schema, required: ["effort"] };
  const unfilled = { ...own, settings: { ...own.settings!, schema: required, defaults: {} } };
  expect(() => createPluginRegistry([{ definition: unfilled }])).not.toThrow();
  expect(runSettingsOf(shared)?.secrets?.map(({ id }) => id)).toEqual(["access"]);
  expect(vmKeyOf(own)?.label).toBe("Sample key");
  expect(() =>
    createPluginRegistry([{ definition: { ...own, settings: { ...own.settings!, secrets: [] } } }]),
  ).toThrow('VM provider "sample" needs a secret with the ID "token".');
  const saved = { "vm-provider:sample": { model: "large" } };
  expect(() => resolvePluginInputs(createPluginRegistry([{ definition: own }]), saved)).toThrow(
    "vm-provider:sample isn't installed",
  );
});

test("a declaration that doesn't fit its own schema is refused", () => {
  const broken: Record<string, unknown>[] = [
    { schemaVersion: 0 },
    { scope: "repository" },
    { schema: { type: "string" } },
    { schema: { type: "object", properties: { "not a key": {} } }, defaults: {} },
    { defaults: { missing: true } },
    { defaults: { model: 1 } },
    { repoOverrideKeys: ["missing"] },
    { fields: [{ id: "missing" }] },
    { fields: [{ id: "model" }, { id: "model" }] },
    { secrets: [{ id: "model", credentialKind: "api-key", label: "Same name as a setting" }] },
    { secrets: [{ id: "access", credentialKind: "api-key" }] },
    { scope: "installation" },
    { fields: [{ id: "effort", scope: "installation" }] },
    { fields: [{ id: "effort", scope: "member" }] },
    { fields: [{ id: "model", workspaceDefault: true }] },
    { actions: [{ id: "go", label: "Go", kind: "script" }] },
    {
      actions: [
        { id: "go", label: "Go", kind: "run" },
        { id: "go", label: "Go again", kind: "run" },
      ],
    },
    { presets: [{ id: "one", label: "One", values: { missing: true } }] },
    { presets: [{ id: "one", label: "One", values: { model: 1 } }] },
    {
      fields: [{ id: "model", scope: "member" }],
      presets: [{ id: "one", label: "One", values: { model: "large" } }],
    },
    { copy: [{ id: "api-key", label: "Key" }] },
    {
      secrets: [{ id: "access", credentialKind: "api-key", label: "Key", input: "voice" }],
    },
  ];
  for (const change of broken) {
    const definition = {
      ...plugin,
      settings: { ...settings, ...change },
    } as unknown as PluginDefinition;
    expect(() => createPluginRegistry([{ definition }]), JSON.stringify(change)).toThrow(
      'Plugin "sample" has invalid settings.',
    );
  }
  expect(() => createPluginRegistry([{ definition: plugin, config: { model: 1 } }])).toThrow(
    "invalid startup config",
  );
});

test("a link needs https and a host that the plugin names", () => {
  const load = (url: string, hosts?: readonly string[]) =>
    createPluginRegistry([
      {
        definition: {
          ...plugin,
          hosts,
          settings: { ...settings, links: [{ label: "Open", url }] },
        },
      },
    ]);
  const hosts = ["sample.example", "sample.example:8443"];
  expect(() => load("https://sample.example/a?b=c", hosts)).not.toThrow();
  expect(() => load("https://sample.example:8443/", hosts)).not.toThrow();
  for (const url of [
    "http://sample.example/",
    "https://other.example/",
    "https://app.sample.example/",
    "https://sample.example.other.example/",
    "https://sample.example:9000/",
    "https://sample.example@other.example/",
    "https://user@sample.example/",
    "javascript:alert(1)",
    "/settings",
  ])
    expect(() => load(url, hosts), url).toThrow(
      'links "Open" to an address that isn\'t https on one of its hosts',
    );
  expect(() => load("https://sample.example/")).toThrow("one of its hosts");
  for (const host of [
    "*.sample.example",
    "https://sample.example",
    "127.0.0.1",
    "localhost",
    "a/b",
  ])
    expect(() => load("https://sample.example/", [...hosts, host]), host).toThrow();
});

test("each form gets only its own settings, and runs get the workspace's", () => {
  const { definition } = createFakeSettingsPlugin();
  const part = (name: "workspace" | "member" | "repository") =>
    settingNames(settingsPart(definition.settings!, name));
  expect(part("workspace")).toEqual(["interval", "region", "team", "language", "label"]);
  expect(part("member")).toEqual(["language", "nickname"]);
  expect(part("repository")).toEqual(["label", "branch"]);
  const run = (values: Record<string, unknown>) =>
    resolvePluginInputs(createPluginRegistry([{ definition }]), { "extension:sample": values });
  expect(run({ team: "core" })[0]!.values).toMatchObject({ team: "core", language: "en" });
  expect(() => run({ nickname: "Ada" })).toThrow("unknown setting");
});

test("an extension's form opens, and work starts, before its first required value is saved", () => {
  const required = pluginSettings({
    schemaVersion: 1,
    scope: "workspace",
    values: z.strictObject({ team: z.string().min(1).meta({ title: "Team" }) }),
  });
  const { definition } = createFakeSettingsPlugin();
  const registry = createPluginRegistry([{ definition: { ...definition, settings: required } }]);
  const read = (saved: Record<string, unknown>, mode: "run" | "settings" = "settings") =>
    resolvePluginInputs(registry, saved, undefined, mode);
  expect(read({})).toEqual([]);
  expect(() => read({ "extension:sample": {} })).toThrow('Check "Team"');
  expect(read({}, "run")).toEqual([]);
  expect(() => read({ "extension:sample": {} }, "run")).toThrow("invalid workspace configuration");
});

test("a repository's keys are checked without the workspace's values and never fill them in", () => {
  const required = { ...schema, required: ["model", "effort"] };
  const definition = definePlugin({
    ...base,
    kind: "extension",
    settings: { ...settings, defaults: undefined, schema: required },
  });
  const read = (workspace: Record<string, unknown>, values: Record<string, unknown>) =>
    resolvePluginInputs(
      createPluginRegistry([{ definition }]),
      { "extension:sample": workspace },
      { source: "trusted-main", commit: "abc", values: { "extension:sample": values } },
    );
  for (const workspace of [{}, { model: "large" }, { model: "large", effort: "low" }]) {
    expect(() => read(workspace, { model: "x" })).toThrow('forbidden repository override "model"');
    expect(() => read(workspace, { typo: "x" })).toThrow('unknown setting "typo"');
    for (const key of ["ghp_marker", "sk-marker", "a [marker](x)", "x".repeat(65)])
      expect(() => read(workspace, { [key]: "x" })).toThrow(
        new Error("extension:sample unknown setting"),
      );
  }
  expect(() => read({ model: "large" }, { effort: "high" })).toThrow(PluginNotSetUp);
  expect(read({ model: "large", effort: "low" }, { effort: "high" })[0]?.values).toEqual({
    model: "large",
    effort: "high",
  });
});

test("work leaves out an extension nobody saved, even one that needs no values", () => {
  const extension = definePlugin({ ...base, kind: "extension", settings });
  const registry = createPluginRegistry([{ definition: extension }]);
  expect(resolvePluginInputs(registry, {})).toEqual([]);
  expect(resolvePluginInputs(registry, {}, undefined, "settings")).toHaveLength(1);
  expect(resolvePluginInputs(registry, { "extension:sample": {} })).toHaveLength(1);
});

test("a check with settings still has its own rules for what the Closeout policy passes to it", () => {
  const input = {
    type: "object",
    additionalProperties: false,
    properties: { count: { type: "number" } },
  } as const;
  const definition = definePlugin({ ...base, kind: "stage", settings, configSchema: input });
  const check = (config: { count?: number; model?: string }) =>
    createPluginRegistry([{ definition, config }]);
  expect(check({ count: 1 }).validateConfig("stage:sample", { model: "large" })).toBe(true);
  expect(() => check({ model: "large" })).toThrow("invalid startup config");
  const broken = { ...definition, configSchema: { type: "nonsense" } };
  expect(() => createPluginRegistry([{ definition: broken }])).toThrow("invalid config schema");
});
