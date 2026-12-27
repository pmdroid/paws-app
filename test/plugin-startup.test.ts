import { expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readSecretFile, writeSecretFile } from "../src/credentials";
import { loadSettings, writeExperimentalSettings } from "../src/config";
import { updateSettingSteps, workspaceAgentChoiceSteps, localOwnerSteps } from "../src/db";
import { startPaws } from "../src/index";
import {
  createPluginRegistry,
  createFakeAgentProvider,
  definePlugin,
  PLUGIN_API_VERSION,
} from "../src/plugins";
import { MINIMUM_RUNNER_VERSION } from "../src/runner-protocol";
import { migratedHome, withHomeStore } from "./helpers";
import { localEnv, openLocalPaws, type LocalServer } from "./local-paws";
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

async function doctor(server: LocalServer) {
  const response = await (await openLocalPaws(server)).request("/api/settings/doctor");
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    checks: Array<{ name: string; ok: boolean; detail: string }>;
  };
  return body.checks.find((check) => check.name === "Experimental plugins");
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

const vmProviders = [
  {
    id: "exe-dev",
    canPlace: true,
    status: { set: false },
  },
  {
    id: "boat",
    canPlace: true,
    status: { set: false },
  },
  {
    id: "hetzner",
    canPlace: false,
    status: { set: false, off: true },
  },
];

test.each([undefined, false])(
  "flag %s skips experimental plugins and keeps all built-in VM providers",
  async (flag) => {
    await withPluginHome(flag, async (env) => {
      const paws = await startPaws(env, { pluginInstallations: [invalid] });
      try {
        expect(await doctor(paws.server)).toBeUndefined();
        expect(await vmCatalogue(paws.server)).toMatchObject({
          plugins: vmProviders,
        });
        expect(await pluginEntry(paws.server, "exe-dev")).toMatchObject({
          scope: "installation",
          canEdit: true,
        });
        expect(await pluginEntry(paws.server, "boat")).toMatchObject({ scope: "workspace" });
        expect(await pluginEntry(paws.server, "hetzner")).toMatchObject({
          scope: "installation",
          canEdit: true,
          secrets: [{ id: "token", label: "Hetzner Cloud API token" }],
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
        name: "Experimental plugins",
        ok: true,
        detail: "vm-provider:fixture-provider@0.1.0",
      });
      expect(await vmCatalogue(paws.server)).toMatchObject({
        plugins: vmProviders,
      });
      await writeExperimentalSettings(env.PAWS_HOME, { pluginSystem: false });
      expect(await doctor(paws.server)).toBeUndefined();
      expect(await vmCatalogue(paws.server)).toMatchObject({
        plugins: vmProviders,
      });
    } finally {
      await paws.stop();
    }
  });
});

test.each([false, true])(
  "malformed Hetzner operator config is rejected with experimental plugins %s",
  async (flag) => {
    await withPluginHome(flag, async (env) => {
      await expect(startPaws({ ...env, PAWS_HETZNER_ISSUE_VM: "not JSON" })).rejects.toThrow(
        "must be valid JSON",
      );
    });
  },
);

test.each([4, undefined])(
  "Hetzner firewall %s stays configured after Experimental Plugins is disabled",
  async (firewallId) => {
    await withPluginHome(true, async (env) => {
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
            vmProviders[0],
            vmProviders[1],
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
            {
              id: "exe-dev",
              status: { off: true },
            },
            { id: "boat", status: { off: false } },
            { id: "hetzner", canPlace: false },
          ],
        });
        expect(await pluginEntry(paws.server, "exe-dev")).toMatchObject({
          workspace: { exeDevImage: true },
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
      vm: {
        label: "Fixture Cloud",
        secret: { name: plugin.name, label: "Fixture key" },
        settings: {
          scope: "workspace",
          restartRequired: false,
          fields: [
            {
              id: "zone",
              label: "Zone",
              type: "text",
              pattern: "^zone-[0-9]+$",
              choices: [{ value: "zone-1", label: "One" }],
            },
          ],
        } as const,
      },
    };
    const paws = await startPaws(env, { pluginInstallations: [{ definition, config: {} }] });
    try {
      expect(await vmCatalogue(paws.server)).toMatchObject({
        plugins: [
          ...vmProviders,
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
      expect((await save("boat", { snapshot: "bsh_123", prepareSnapshot: false })).status).toBe(
        200,
      );
      expect((await save("exe-dev", { exeDevStandalone: true })).status).toBe(200);
      expect(await pluginEntry(paws.server, "exe-dev")).toMatchObject({
        workspace: { exeDevStandalone: true },
        effective: { exeDevStandalone: true, exeDevImage: false },
      });
      expect(await pluginEntry(paws.server, "boat")).toMatchObject({
        workspace: { snapshot: "bsh_123", prepareSnapshot: false },
      });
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
      configSchema: { type: "object", properties: {} },
      configuration: { schemaVersion: 1, repoOverrideKeys: [] },
    };
    const unsupported = createFakeAgentProvider("requires-slots");
    unsupported.definition = {
      ...unsupported.definition,
      configSchema: { type: "object", properties: {} },
      configuration: {
        schemaVersion: 1,
        repoOverrideKeys: [],
        secretSlots: [{ id: "example", credentialKind: "example" }],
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
      expect(enabled.agents.map((p) => p.id)).toEqual([
        "claude",
        "codex",
        "opencode",
        "sample-agent",
      ]);
      expect(enabled.agents.at(-1)).toMatchObject({ label: "Sample agent", version: "0.2.0" });
      expect(enabled.selected).toBeNull();
      await writeExperimentalSettings(env.PAWS_HOME, { pluginSystem: true });
      expect((await labels()).length).toBe(3);
      expect(await catalogue()).toEqual(enabled);
    } finally {
      await paws.stop();
    }
  });
});

test("VM forms reject password fields, duplicate IDs and malformed patterns at registration", () => {
  const field = { id: "group", label: "Group", type: "text" } as const;
  const vm = { label: "Fixture", secret: { name: plugin.name, label: "Token" } };
  for (const fields of [
    [{ ...field, type: "password" as const }],
    [field, field],
    [{ ...field, pattern: "[" }],
  ]) {
    const settings = { scope: "workspace", restartRequired: false, fields } as const;
    expect(() =>
      createPluginRegistry([{ definition: { ...plugin, vm: { ...vm, settings } } }]),
    ).toThrow("Invalid VM settings");
  }
});
