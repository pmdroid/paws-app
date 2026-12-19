import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { startPaws } from "../src/index";
import { definePlugin, PLUGIN_API_VERSION } from "../src/plugins";
import { migratedHome } from "./helpers";

const plugin = definePlugin({
  kind: "vm-provider",
  name: "fixture-provider",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.1.0",
  configSchema: { type: "object", additionalProperties: false },
  needs: [],
});

test("Paws refuses to start when a trusted plugin has invalid config", async () => {
  await expect(
    startPaws({}, { pluginInstallations: [{ definition: plugin, config: { unexpected: true } }] }),
  ).rejects.toThrow('Plugin "fixture-provider" has invalid startup config.');
});

test("the Doctor endpoint lists plugins passed to startup", async () => {
  const home = await migratedHome();
  const paws = await startPaws(
    { PAWS_HOME: home, PAWS_PORT: "0", PAWS_HOST: "127.0.0.1" },
    { pluginInstallations: [{ definition: plugin, config: {} }] },
  );
  try {
    const response = await fetch(new URL("/api/settings/doctor", paws.server.url));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      checks: expect.arrayContaining([
        { name: "Built-in plugins", ok: true, detail: "vm-provider:fixture-provider@0.1.0" },
      ]),
    });
  } finally {
    await paws.stop();
    rmSync(home, { force: true, recursive: true });
  }
});
