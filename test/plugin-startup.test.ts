import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { writeExperimentalSettings } from "../src/config";
import { startPaws } from "../src/index";
import { definePlugin, PLUGIN_API_VERSION } from "../src/plugins";
import { migratedHome, withHomeStore } from "./helpers";
import { seedSettings } from "./saved-settings";

const plugin = definePlugin({
  kind: "vm-provider",
  name: "fixture-provider",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.1.0",
  configSchema: { type: "object", additionalProperties: false },
  needs: [],
});
const invalid = { definition: plugin, config: { unexpected: true } } as const;

async function withPluginHome(
  flag: boolean | undefined,
  work: (env: { PAWS_HOME: string; PAWS_PORT: string; PAWS_HOST: string }) => Promise<void>,
) {
  const home = await migratedHome();
  try {
    if (flag !== undefined)
      await withHomeStore(home, (db) =>
        seedSettings(db, `[experimental]\nplugin_system = ${flag}\n`),
      );
    await work({ PAWS_HOME: home, PAWS_PORT: "0", PAWS_HOST: "127.0.0.1" });
  } finally {
    rmSync(home, { force: true, recursive: true });
  }
}

async function doctor(server: Bun.Server<undefined>) {
  const response = await fetch(new URL("/api/settings/doctor", server.url));
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    checks: Array<{ name: string; ok: boolean; detail: string }>;
  };
  return body.checks.find((check) => check.name === "Built-in plugins");
}

async function vmCatalogue(server: Bun.Server<undefined>) {
  const response = await fetch(new URL("/api/settings/vm-providers", server.url));
  expect(response.status).toBe(200);
  return response.json();
}

test.each([undefined, false])(
  "flag %s leaves startup and Doctor on the legacy path",
  async (flag) => {
    await withPluginHome(flag, async (env) => {
      const paws = await startPaws(env, { pluginInstallations: [invalid] });
      try {
        expect(await doctor(paws.server)).toBeUndefined();
        expect(await vmCatalogue(paws.server)).toMatchObject({
          pluginsEnabled: false,
          plugins: [],
        });
      } finally {
        await paws.stop();
      }
    });
  },
);

test("Paws refuses to start with invalid plugin config when enabled", async () => {
  await withPluginHome(true, async (env) => {
    await expect(startPaws(env, { pluginInstallations: [invalid] })).rejects.toThrow(
      'Plugin "fixture-provider" has invalid startup config.',
    );
  });
});

test("Doctor lists enabled plugins and hides them when the flag is turned off", async () => {
  await withPluginHome(true, async (env) => {
    const paws = await startPaws(env, {
      pluginInstallations: [{ definition: plugin, config: {} }],
    });
    try {
      expect(await doctor(paws.server)).toEqual({
        name: "Built-in plugins",
        ok: true,
        detail: "vm-provider:fixture-provider@0.1.0",
      });
      expect(await vmCatalogue(paws.server)).toMatchObject({ pluginsEnabled: true, plugins: [] });
      await writeExperimentalSettings(env.PAWS_HOME, { pluginSystem: false });
      expect(await doctor(paws.server)).toBeUndefined();
      expect(await vmCatalogue(paws.server)).toMatchObject({ pluginsEnabled: false, plugins: [] });
    } finally {
      await paws.stop();
    }
  });
});

test("enabled Paws registers the preinstalled VM adapters", async () => {
  await withPluginHome(true, async (env) => {
    const paws = await startPaws(env);
    try {
      expect(await doctor(paws.server)).toEqual({
        name: "Built-in plugins",
        ok: true,
        detail: "vm-provider:exe-dev@0.1.0, vm-provider:boat@0.1.0, vm-provider:hetzner@0.1.0",
      });
      expect(await vmCatalogue(paws.server)).toMatchObject({
        pluginsEnabled: true,
        plugins: [
          { id: "exe-dev", status: { set: false } },
          { id: "boat", status: { set: false } },
          { id: "hetzner", canPlace: false, status: { set: false, off: true } },
        ],
      });
    } finally {
      await paws.stop();
    }
  });
});

test("malformed Hetzner operator config is ignored when plugins are disabled and refused when enabled", async () => {
  const PAWS_HETZNER_ISSUE_VM = "not JSON";
  await withPluginHome(false, async (env) => {
    const paws = await startPaws({ ...env, PAWS_HETZNER_ISSUE_VM });
    try {
      expect(await doctor(paws.server)).toBeUndefined();
    } finally {
      await paws.stop();
    }
  });
  await withPluginHome(true, async (env) => {
    await expect(startPaws({ ...env, PAWS_HETZNER_ISSUE_VM })).rejects.toThrow(
      "must be valid JSON",
    );
  });
});
