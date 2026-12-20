import { describe, expect, test } from "bun:test";

import { createPluginRegistry, definePlugin, PLUGIN_API_VERSION } from ".";

const sample = definePlugin({
  kind: "stage",
  name: "sample-verify",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.1.0",
  needs: [],
  configSchema: {
    type: "object",
    properties: { enabled: { type: "boolean" } },
    required: ["enabled"],
    additionalProperties: false,
  },
});

describe("built-in plugin registry", () => {
  test("resolves only installed names within the selected kind", () => {
    const registry = createPluginRegistry([{ definition: sample, config: { enabled: true } }]);
    expect(registry.resolveInstalled("stage", "sample-verify")).toEqual(sample);
    expect(registry.resolveInstalled("vm-provider", "sample-verify")).toBeUndefined();
    expect(registry.resolveInstalled("stage", "./sample-verify")).toBeUndefined();
    expect(registry.list()).toEqual([
      { kind: "stage", name: "sample-verify", implementationVersion: "0.1.0", apiVersion: 1 },
    ]);
    expect(createPluginRegistry([]).list()).toEqual([]);
  });

  test("names the registration with an unsupported API version", () => {
    // @ts-expect-error Runtime registration may come from a stale installed plugin.
    expect(() => createPluginRegistry([{ definition: { ...sample, apiVersion: 9 } }])).toThrow(
      /sample-verify.*apiVersion/,
    );
  });

  test("names malformed schemas and invalid config without echoing input", () => {
    expect(() =>
      createPluginRegistry([{ definition: { ...sample, configSchema: { type: "invalid" } } }]),
    ).toThrow(/sample-verify.*config schema/);
    expect(() =>
      createPluginRegistry([{ definition: sample, config: { enabled: "not-for-logs" } }]),
    ).toThrow('Plugin "sample-verify" has invalid startup config.');
  });

  test("rejects duplicate registrations before exposing any registry", () => {
    expect(() => createPluginRegistry([{ definition: sample }, { definition: sample }])).toThrow(
      /Duplicate plugin "sample-verify"/,
    );
  });
});
