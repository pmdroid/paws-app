import { expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readSecretFile, writeSecretFile } from "../src/credentials";
import { loadSettings, writeExperimentalSettings } from "../src/config";
import { updateSettingSteps, workspaceAgentChoiceSteps, localOwnerSteps } from "../src/db";
import { startPaws } from "../src/index";
import { createFakeAgentProvider, definePlugin, PLUGIN_API_VERSION } from "../src/plugins";
import { MINIMUM_RUNNER_VERSION } from "../src/runner-protocol";
import { migratedHome, withHomeStore } from "./helpers";
import { localEnv, openLocalPaws, type LocalServer } from "./local-paws";
import { seedSettings } from "./saved-settings";
import { installPackagedPlugin } from "./packaged-plugin";
import { workspaceSettings } from "./plugin-values";

const plugin = definePlugin({
  kind: "vm-provider",
  name: "fixture-provider",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.1.0",
  needs: [],
  settings: {
    schemaVersion: 1,
    scope: "workspace",
    schema: { type: "object", additionalProperties: false },
    secrets: [{ id: "token", credentialKind: "api-token", label: "Fixture key" }],
  },
});
const invalid = { definition: plugin, config: { unexpected: true } } as const;

async function withPluginHome(
  flag: boolean | undefined,
  work: (env: Record<string, string> & { PAWS_HOME: string }) => Promise<void>,
) {
  const home = await migratedHome();
  try {
    if (flag !== undefined)
      await withHomeStore(home, (db) =>
        seedSettings(db, `[experimental]\nplugin_system = ${flag}\n`),
      );
    await work({ ...localEnv(home), PAWS_HOME: home });
  } finally {
    rmSync(home, { force: true, recursive: true });
  }
}

async function doctor(server: LocalServer, name = "Experimental plugins") {
  const response = await (await openLocalPaws(server)).request("/api/settings/doctor");
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    checks: Array<{ name: string; ok: boolean; detail: string }>;
  };
  return body.checks.find((check) => check.name === name);
}

async function vmCatalogue(server: LocalServer) {
  const response = await (await openLocalPaws(server)).request("/api/settings/vm-providers");
  expect(response.status).toBe(200);
  return response.json();
}

type PluginEntry = { id: string; revision: number; workspace: Record<string, unknown> };
async function pluginEntry(server: LocalServer, name: string) {
  const response = await (await openLocalPaws(server)).request("/api/settings/plugins");
  expect(response.status).toBe(200);
  const { entries } = (await response.json()) as { entries: PluginEntry[] };
  return entries.find(({ id }) => id === "vm-provider:" + name);
}

test.each([undefined, false])(
  "flag %s skips experimental plugins, and a new Paws has no cloud VM provider and says so",
  async (flag) => {
    await withPluginHome(flag, async (env) => {
      const paws = await startPaws(env, { pluginInstallations: [invalid] });
      try {
        expect(await doctor(paws.server)).toBeUndefined();
        expect(await vmCatalogue(paws.server)).toMatchObject({ plugins: [] });
        for (const name of ["exe-dev", "boat", "hetzner"])
          expect(await pluginEntry(paws.server, name)).toBeUndefined();
        const setup = await (await openLocalPaws(paws.server)).request("/api/setup");
        expect(await setup.json()).toMatchObject({ plugins: { place: "missing" } });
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
        name: "Experimental plugins",
        ok: true,
        detail: "vm-provider:fixture-provider@0.1.0",
      });
      expect(await vmCatalogue(paws.server)).toMatchObject({
        plugins: [{ id: plugin.name, canPlace: false, status: { set: false } }],
      });
      await writeExperimentalSettings(env.PAWS_HOME, { pluginSystem: false });
      expect(await doctor(paws.server)).toBeUndefined();
      expect(await vmCatalogue(paws.server)).toMatchObject({ plugins: [] });
    } finally {
      await paws.stop();
    }
  });
});

const installHetzner = (home: string) =>
  withHomeStore(home, (db) => installPackagedPlugin(db, "hetzner"));

test("malformed Hetzner operator config stops only the Hetzner plugin", async () => {
  await withPluginHome(false, async (env) => {
    await installHetzner(env.PAWS_HOME);
    const paws = await startPaws({ ...env, PAWS_HETZNER_ISSUE_VM: "not JSON" });
    try {
      const check = await doctor(paws.server, "Plugin @pmdroid/paws-plugin-hetzner");
      expect(check).toMatchObject({ ok: false });
      expect(check?.detail).toContain("failed to start");
      expect(await vmCatalogue(paws.server)).toMatchObject({ plugins: [] });
    } finally {
      await paws.stop();
    }
  });
});

test.each([4, undefined])(
  "Hetzner firewall %s stays configured after Experimental Plugins is disabled",
  async (firewallId) => {
    await withPluginHome(true, async (env) => {
      await installHetzner(env.PAWS_HOME);
      const serverCaFile = join(env.PAWS_HOME, "canary-ca.pem");
      writeFileSync(
        serverCaFile,
        "-----BEGIN CERTIFICATE-----\nZml4dHVyZQ==\n-----END CERTIFICATE-----\n",
      );
      const PAWS_HETZNER_ISSUE_VM = JSON.stringify({
        placement: true,
        serverType: "cpx31",
        image: "ubuntu-24.04",
        location: "fsn1",
        firewallId,
        installationId: "isolated-paws",
        size: { vcpus: 4, memoryGb: 8, diskGb: 80 },
        runnerVersion: MINIMUM_RUNNER_VERSION.join("."),
        runnerSha256: { amd64: "a".repeat(64) },
        controlPlaneUrl: "https://paws.example.com",
        runnerApiUrl: "https://runner.example.com",
        serverCaFile,
        quote: {
          currency: "USD",
          location: "fsn1",
          serverType: "cpx31",
          serverHourlyUsdMicros: 40_000,
          primaryIpv4HourlyUsdMicros: 2_000,
          hourlyCeilingUsdMicros: 50_000,
          expiresAt: Date.now() + 300_000,
        },
      });
      const source = { ...env, PAWS_HETZNER_ISSUE_VM };
      const expectInstalledWithoutKey = async (server: LocalServer) => {
        expect(await vmCatalogue(server)).toMatchObject({
          plugins: [
            {
              id: "hetzner",
              canPlace: false,
              status: { set: false, off: true },
            },
          ],
        });
        // Why: The operator's profile holds the settings, so the page asks only for the first key.
        expect(await pluginEntry(server, "hetzner")).toMatchObject({
          canEdit: true,
          schema: { properties: {} },
          secrets: [{ id: "token" }],
          workspace: {},
        });
      };
      const paws = await startPaws(source);
      try {
        await writeExperimentalSettings(env.PAWS_HOME, { pluginSystem: false });
        await expectInstalledWithoutKey(paws.server);
      } finally {
        await paws.stop();
      }
      const restarted = await startPaws(source);
      try {
        await expectInstalledWithoutKey(restarted.server);
      } finally {
        await restarted.stop();
      }
    });
  },
  20_000,
);

test("Hetzner settings saved in the dashboard load without operator configuration", async () => {
  await withPluginHome(false, async (env) => {
    await installHetzner(env.PAWS_HOME);
    await withHomeStore(env.PAWS_HOME, (db) =>
      db.transaction((q) =>
        updateSettingSteps(q, "vm-provider.hetzner.setup", () =>
          JSON.stringify({
            installationId: "paws-0123456789abcdef",
            serverType: "cpx31",
            location: "fsn1",
            size: { vcpus: 4, memoryGb: 8, diskGb: 160 },
            architecture: "amd64",
            serverHourlyUsdMicros: 40_000,
            primaryIpv4HourlyUsdMicros: 2_000,
            runnerVersion: MINIMUM_RUNNER_VERSION.join("."),
            runnerSha256: "a".repeat(64),
            placement: true,
          }),
        ),
      ),
    );
    writeSecretFile(join(env.PAWS_HOME, "secrets", "hetzner-token"), "fixture-only-key");
    const paws = await startPaws(env);
    try {
      const catalogue = (await vmCatalogue(paws.server)) as { plugins: Array<{ id: string }> };
      const hetzner = catalogue.plugins.find(({ id }) => id === "hetzner");
      // Why: This Paws listens on localhost, which a Hetzner VM cannot reach, so placement stays off.
      expect(hetzner).toMatchObject({
        canPlace: false,
        note: expect.stringContaining("public HTTPS address"),
      });
      expect(await pluginEntry(paws.server, "hetzner")).toMatchObject({
        restartRequired: true,
        workspace: { location: "fsn1", serverType: "cpx31", serverHourlyUsd: "0.04" },
      });
      expect(JSON.stringify(catalogue)).not.toContain("fixture-only-key");
    } finally {
      await paws.stop();
    }
  });
}, 30_000);

test("provider configuration, retired off switches and existing secret survive repeated startup", async () => {
  await withPluginHome(false, async (env) => {
    await withHomeStore(env.PAWS_HOME, (db) =>
      seedSettings(
        db,
        '[experimental]\nplugin_system = false\n[vm_sizes]\nprovider = "boat"\noff_providers = ["exe-dev", "instabox"]\n[issue_vm]\nexe_dev_image = true\n',
      ),
    );
    const token = join(env.PAWS_HOME, "secrets", "hetzner-token");
    writeSecretFile(token, "fixture-only-key");
    for (let restart = 0; restart < 2; restart++) {
      const paws = await startPaws(env);
      try {
        const config = loadSettings(env.PAWS_HOME);
        expect(config.vmSizes).toEqual({ offProviders: ["exe-dev"] });
        expect(await doctor(paws.server)).toBeUndefined();
        const catalogue = await vmCatalogue(paws.server);
        expect(catalogue).toMatchObject({
          plugins: [
            { id: "hetzner", canPlace: false, installed: false, status: { set: true } },
            { id: "exe-dev", canPlace: false, installed: false, status: { off: true } },
          ],
        });
        expect(readSecretFile(token, false)).toBe("fixture-only-key");
        expect(JSON.stringify(catalogue)).not.toContain("fixture-only-key");
      } finally {
        await paws.stop();
      }
    }
  });
}, 30_000);

test("a VM plugin with a declared key appears without enabling placement", async () => {
  await withPluginHome(true, async (env) => {
    const definition = {
      ...plugin,
      vm: { label: "Fixture Cloud" },
      settings: {
        ...plugin.settings,
        schema: {
          type: "object",
          properties: { zone: { type: "string", oneOf: [{ const: "zone-1", title: "One" }] } },
        },
      },
    };
    const paws = await startPaws(env, { pluginInstallations: [{ definition, config: {} }] });
    try {
      expect(await vmCatalogue(paws.server)).toMatchObject({
        plugins: [
          {
            id: plugin.name,
            label: "Fixture Cloud",
            canPlace: false,
            credential: { key: plugin.name },
          },
        ],
      });
      const { request } = await openLocalPaws(paws.server);
      const save = async (name: string, values: unknown, expectedRevision?: number) =>
        request("/api/settings/plugins", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "vm-provider:" + name,
            expectedRevision:
              expectedRevision ?? (await pluginEntry(paws.server, name))?.revision ?? 0,
            values,
          }),
        });
      expect(await pluginEntry(paws.server, plugin.name)).toMatchObject({
        scope: "workspace",
        revision: 0,
        workspace: {},
      });
      expect((await save(plugin.name, { zone: "bad" })).status).toBe(400);
      expect((await save(plugin.name, { zone: "zone-1" })).status).toBe(200);
      expect((await save(plugin.name, { zone: "zone-1" }, 0)).status).toBe(409);
      expect(await pluginEntry(paws.server, plugin.name)).toMatchObject({
        workspace: { zone: "zone-1" },
      });
      expect((await save(plugin.name, { zone: "zone-2" })).status).toBe(400);
      expect((await save(plugin.name, { zone: "" })).status).toBe(200);
      expect((await pluginEntry(paws.server, plugin.name))?.workspace).toEqual({});
      await writeExperimentalSettings(env.PAWS_HOME, { pluginSystem: false });
      expect((await save(plugin.name, { zone: "zone-1" })).status).toBe(404);
    } finally {
      await paws.stop();
    }
  });
});

test("trusted agent registrations work without the plugin switch, also in nested database steps", async () => {
  await withPluginHome(false, async (env) => {
    const provider = createFakeAgentProvider();
    provider.definition = {
      ...provider.definition,
      settings: workspaceSettings(),
    };
    const unsupported = createFakeAgentProvider("requires-slots");
    unsupported.definition = {
      ...unsupported.definition,
      settings: {
        ...workspaceSettings(),
        secrets: [{ id: "example", credentialKind: "example", label: "Example" }],
      },
    };
    const paws = await startPaws(env, {
      agentProviders: {
        allowed: new Set(["sample-agent", "requires-slots", "no-config"]),
        experimental: () => [
          provider,
          unsupported,
          createFakeAgentProvider("no-config"),
          createFakeAgentProvider("not-allowed"),
        ],
      },
    });
    try {
      const labels = () =>
        paws.store.transaction((q) =>
          q.transaction(function* (nested) {
            yield* [];
            return [...(nested.agentProviders?.() ?? [])];
          }),
        );
      const owner = await paws.store.run(localOwnerSteps);
      expect(owner).not.toBeNull();
      const catalogue = () =>
        paws.store.run((q) => workspaceAgentChoiceSteps(q, owner!.workspaceId));
      expect(await labels()).toEqual([
        ["sample-agent", "Sample agent"],
        ["requires-slots", "Sample agent"],
        ["no-config", "Sample agent"],
      ]);
      const enabled = await catalogue();
      expect(enabled.agents.map((p) => p.id)).toEqual(["sample-agent"]);
      expect(enabled.agents.at(-1)).toMatchObject({ label: "Sample agent", version: "0.2.0" });
      expect(enabled.selected).toEqual({ agent: "sample-agent", model: null });
      await writeExperimentalSettings(env.PAWS_HOME, { pluginSystem: true });
      expect((await labels()).length).toBe(3);
      expect(await catalogue()).toEqual(enabled);
    } finally {
      await paws.stop();
    }
  });
});
