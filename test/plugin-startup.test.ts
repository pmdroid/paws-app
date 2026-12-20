import { expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeExperimentalSettings } from "../src/config";
import { startPaws } from "../src/index";
import { definePlugin, PLUGIN_API_VERSION } from "../src/plugins";
import { MINIMUM_RUNNER_VERSION } from "../src/runner-protocol";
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
  return body.checks.find((check) => check.name === "Experimental plugins");
}

async function vmCatalogue(server: Bun.Server<undefined>) {
  const response = await fetch(new URL("/api/settings/vm-providers", server.url));
  expect(response.status).toBe(200);
  return response.json();
}

const vmProviders = [
  { id: "exe-dev", canPlace: true, status: { set: false } },
  { id: "boat", canPlace: true, status: { set: false } },
  { id: "hetzner", canPlace: false, status: { set: false, off: true } },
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
      const expectInstalledWithoutKey = async (server: Bun.Server<undefined>) => {
        expect(await vmCatalogue(server)).toMatchObject({
          plugins: [
            vmProviders[0],
            vmProviders[1],
            { id: "hetzner", canPlace: false, status: { set: true, off: true } },
          ],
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
