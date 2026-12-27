import { expect, test } from "bun:test";
import {
  createPluginRegistry,
  definePlugin,
  PLUGIN_API_VERSION,
  resolvePluginInputs,
  runSettingsOf,
  vmKeyOf,
  type PluginDefinition,
  type PluginSettingsDeclaration,
} from ".";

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

test("a plugin that declares settings in an old field is refused", () => {
  const vm = { label: "Sample" };
  const old: [string, Record<string, unknown>][] = [
    ["configuration", { configuration: { schemaVersion: 1 } }],
    ["configSchema", { configSchema: schema }],
    ["vm.settings", { kind: "vm-provider", vm: { ...vm, settings: { fields: [] } } }],
    ["vm.secret", { kind: "vm-provider", vm: { ...vm, secret: { name: "sample", label: "Key" } } }],
  ];
  for (const [field, change] of old)
    for (const definition of [
      { ...base, ...change },
      { ...plugin, ...change },
    ])
      expect(() =>
        createPluginRegistry([{ definition: definition as unknown as PluginDefinition }]),
      ).toThrow(
        `Plugin "sample" declares its settings in "${field}", which this Paws doesn't read. Declare them in "settings" and build the plugin again.`,
      );
  // Why: These two kinds use `configSchema` for something else than their settings.
  for (const kind of ["issue-provider", "stage"] as const)
    expect(() =>
      createPluginRegistry([{ definition: { ...base, kind, configSchema: schema } }]),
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
