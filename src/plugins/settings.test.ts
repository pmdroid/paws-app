import { expect, test } from "bun:test";
import {
  createPluginRegistry,
  definePlugin,
  PLUGIN_API_VERSION,
  pluginSettingsOf,
  resolvePluginInputs,
  runSettingsOf,
  usesOldSettings,
  vmPluginKey,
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
const oldPlugin = definePlugin({
  ...base,
  configSchema: schema,
  configuration: {
    schemaVersion: 1,
    defaults: { model: "small" },
    repoOverrideKeys: ["effort"],
    secretSlots: [{ id: "access", credentialKind: "api-key" }],
  },
});
const oldVm = definePlugin({
  ...base,
  kind: "vm-provider",
  vm: {
    label: "Sample",
    secret: { name: "sample", label: "Sample key", help: "From its site." },
    settings: {
      scope: "installation",
      restartRequired: true,
      fields: [
        { id: "small", type: "boolean", label: "Small VMs" },
        {
          id: "region",
          type: "text",
          label: "Region",
          help: "Near you.",
          required: true,
          pattern: "^[a-z]+$",
          choices: [{ value: "eu", label: "Europe" }],
        },
      ],
    },
  },
});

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

test("the new declaration gives a run the same settings as the old fields", () => {
  const [now] = inputs(plugin);
  expect(now?.values).toEqual({ model: "large", effort: "high" });
  // Invariant: A run that started before the plugin moved must still match it.
  expect(inputs(oldPlugin)).toEqual([now!]);
  expect(usesOldSettings(plugin)).toBe(false);
  expect(usesOldSettings(oldPlugin)).toBe(true);
  // Why: The startup journal asks this about plugins whose old fields nobody checked.
  const sloppy = { ...base, configuration: { schemaVersion: 1, secretSlots: [null] } };
  expect(usesOldSettings(sloppy as unknown as PluginDefinition)).toBe(true);
});

test("a VM plugin's old form and key read as one declaration", () => {
  expect(pluginSettingsOf(oldVm)).toEqual({
    schemaVersion: 1,
    scope: "installation",
    restartRequired: true,
    schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        small: { type: "boolean" },
        region: {
          type: "string",
          pattern: "^[a-z]+$",
          oneOf: [{ const: "eu", title: "Europe" }],
        },
      },
      required: ["region"],
    },
    secrets: [
      { id: "token", credentialKind: "api-token", label: "Sample key", help: "From its site." },
    ],
    fields: [
      { id: "small", label: "Small VMs", scope: "installation" },
      { id: "region", label: "Region", help: "Near you.", scope: "installation" },
    ],
  });
  expect(vmPluginKey({ definition: oldVm })?.label).toBe("Sample key");
  expect(runSettingsOf(oldVm)).toBeNull();
  expect(() => createPluginRegistry([{ definition: oldVm }])).not.toThrow();
});

test("a VM plugin with both old forms keeps every setting, and runs still get only the general ones", () => {
  const both: PluginDefinition = {
    ...oldVm,
    configSchema: { type: "object", properties: { count: { type: "integer" } } },
    configuration: {
      schemaVersion: 3,
      repoOverrideKeys: ["count"],
      secretSlots: [{ id: "access", credentialKind: "api-key" }],
    },
  };
  const all = pluginSettingsOf(both);
  expect(all?.schemaVersion).toBe(3);
  expect(Object.keys(all?.schema.properties as object)).toEqual(["count", "small", "region"]);
  expect(all?.secrets?.map(({ id }) => id)).toEqual(["token", "access"]);
  const run = resolvePluginInputs(createPluginRegistry([{ definition: both }]), {
    "vm-provider:sample": { count: 2 },
  });
  expect(run[0]?.values).toEqual({ count: 2 });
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
  expect(vmPluginKey({ definition: own })?.label).toBe("Sample key");
  expect(() =>
    createPluginRegistry([{ definition: { ...own, settings: { ...own.settings!, secrets: [] } } }]),
  ).toThrow('VM provider "sample" needs a secret with the ID "token".');
  // Invariant: Values that an older version of the plugin saved must not stop a run.
  const saved = { "vm-provider:sample": { model: "large" } };
  expect(resolvePluginInputs(createPluginRegistry([{ definition: own }]), saved)).toEqual([]);
  expect(() => resolvePluginInputs(createPluginRegistry([]), saved)).toThrow("Unknown plugin");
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
