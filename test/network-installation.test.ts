import { test, expect } from "bun:test";
import { rmSync } from "node:fs";
import { migratedHome, withHomeStore } from "./helpers";
import { localEnv, openLocalPaws } from "./local-paws";
import { installPackagedPlugin } from "./packaged-plugin";
import { startPaws } from "../src/index";
import { putVmProviderCheckSteps, updateSettingSteps, vmProviderCheckSteps } from "../src/db";
import { setJournalSink } from "../src/journal";
import { networkFor, networkSchema } from "../src/network";
import { definePlugin, type NetworkPlugin } from "../src/plugins";
import { createNetworkHost } from "../src/settings";
import { tailscalePlugin } from "./network-fixture";
import { tempStore } from "./pglite";

test("Paws uses Tailscale after its key is saved and a restart, and an explicit switch to Direct survives a restart", async () => {
  const home = await migratedHome();
  const key = "tskey-auth-synthetic-fixture";
  try {
    const restart = async () => {
      const instance = await startPaws(localEnv(home), {
        networkAddress: { run: async () => ({ code: 127, stdout: "", stderr: "" }) },
      });
      const { request } = await openLocalPaws(instance.server);
      const status = (await (await request("/api/settings/vm-providers")).json()) as {
        network: unknown;
      };
      return { instance, request, status };
    };
    const plain = await restart();
    try {
      expect(plain.status.network).toMatchObject({
        active: "direct",
        next: { network: "direct", reason: "No network plugin is installed." },
        choices: ["auto", "direct"],
        check: { ok: true },
      });
      expect((await plain.request("/api/settings/runner-vm-keys")).status).toBe(404);
    } finally {
      await plain.instance.stop();
    }
    await withHomeStore(home, (db) => installPackagedPlugin(db, "tailscale"));
    const keyless = await restart();
    try {
      expect(keyless.status.network).toMatchObject({
        active: "direct",
        next: { network: "direct", reason: "No key is saved for Tailscale." },
      });
      const send = (method: string, path: string, body: unknown) =>
        keyless.request("/api/settings/" + path, {
          method,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      const credential = { id: "network:tailscale", slot: "credential", version: 0, secret: key };
      expect((await send("POST", "plugins", credential)).status).toBe(200);
      const listed = await send("PUT", "vm-providers", {
        network: "auto",
        direct: { private: ["10.9.0.0/24"] },
      });
      expect(((await listed.json()) as { network: unknown }).network).toMatchObject({
        active: "direct",
        next: { network: "tailscale", reason: "Tailscale is installed and has its key." },
        automatic: "tailscale",
        settings: { network: "auto", direct: { private: ["10.9.0.0/24"] } },
      });
    } finally {
      await keyless.instance.stop();
    }
    const { instance, request, status } = await restart();
    try {
      expect(status.network).toMatchObject({
        active: "tailscale",
        settings: { network: "auto", direct: { private: ["10.9.0.0/24"], preview_host: null } },
        choices: ["auto", "direct", "tailscale"],
      });
      expect(await networkFor(instance.store)?.plugin?.join?.configured()).toBe(true);
      const entries = (
        (await (await request("/api/settings/plugins")).json()) as {
          entries: { id: string; revision: number }[];
        }
      ).entries;
      expect(JSON.stringify(entries)).not.toContain(key);
      const entry = entries.find((e: { id: string }) => e.id === "network:tailscale")!;
      expect(entry).toMatchObject({
        scope: "installation",
        bindings: [{ id: "credential", version: 1 }],
      });
      const rejected = {
        name: entry.id,
        state: "rejected" as const,
        message: "Previous key refused",
        facts: [],
        checkedAt: 1000,
        lastWorkingAt: null,
      };
      const record = () => instance.store.run((q) => putVmProviderCheckSteps(q, rejected));
      const check = () => instance.store.run((q) => vmProviderCheckSteps(q, entry.id));
      await record();
      const bind = (version: number, secret?: string) =>
        request("/api/settings/plugins", {
          method: secret ? "POST" : "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: entry.id, slot: "credential", version, secret }),
        });
      expect((await bind(1, "invalid")).status).toBe(400);
      expect(await check()).toMatchObject(rejected);
      const updated = await bind(1, "tskey-auth-replacement-fixture");
      expect(updated.status).toBe(200);
      expect(await check()).toBeNull();
      expect(
        await networkFor(instance.store)?.plugin?.join?.credential({
          vmId: "test",
          name: "test",
          provider: "exe-dev",
        }),
      ).toBe("tskey-auth-replacement-fixture");
      expect((await bind(2, "tskey-client-kAbC1CNTRL-s3cr3t")).status).toBe(200);
      await record();
      expect((await bind(3)).status).toBe(200);
      expect(await check()).toBeNull();
      expect(await networkFor(instance.store)?.plugin?.join?.configured()).toBe(false);
      const put = (path: string, body: unknown) =>
        request("/api/settings/" + path, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      expect(
        (
          await put("plugins", {
            id: entry.id,
            expectedRevision: entry.revision,
            values: { tag: "tag:local-dev" },
          })
        ).status,
      ).toBe(200);
      expect(
        (await put("vm-providers", { network: "direct", direct: { private: ["10.0.0.0/55"] } }))
          .status,
      ).toBe(400);
      expect(
        (
          await put("vm-providers", {
            network: "direct",
            direct: { private: ["10.8.0.0/24", "*.wg.internal"] },
          })
        ).status,
      ).toBe(200);
    } finally {
      await instance.stop();
    }
    const again = await restart();
    try {
      expect(again.status.network).toMatchObject({
        active: "direct",
        next: { network: "direct", reason: "An admin chose Direct." },
        settings: { direct: { private: ["10.8.0.0/24", "*.wg.internal"] } },
      });
      expect(networkFor(again.instance.store)?.plugin).toBeUndefined();
    } finally {
      await again.instance.stop();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 60000);

const plugin = (name: string, key: boolean | Error = true): NetworkPlugin => ({
  definition: definePlugin({
    kind: "network",
    name,
    apiVersion: 1,
    implementationVersion: "0.0.1",
    needs: [],
  }),
  addresses: { label: `on ${name}`, hosts: ["*.ts.net"], ranges: ["100.64.0.0/10"] },
  join: {
    ...tailscalePlugin().join!,
    configured: async () => {
      if (key instanceof Error) throw key;
      return key;
    },
  },
});
const tailscale = plugin("tailscale");
const outside = "PAWS_RUNNER_ENROLLMENT_URL has an address outside Tailscale. ";
test.each<
  [string, unknown, readonly NetworkPlugin[], string | null, { network: string; reason: string }]
>([
  ["no plugin", {}, [], null, direct("No network plugin is installed.")],
  ["no key", {}, [plugin("tailscale", false)], null, direct("No key is saved for Tailscale.")],
  ["a key", {}, [tailscale], null, onTailscale()],
  ["an unreadable key", {}, [plugin("tailscale", new Error("bad"))], null, onTailscale()],
  ["a saved Direct", { network: "direct" }, [tailscale], null, direct("An admin chose Direct.")],
  [
    "a saved plugin",
    { network: "tailscale" },
    [tailscale, plugin("meshnet")],
    "https://paws.example.com",
    onTailscale("An admin chose Tailscale."),
  ],
  [
    "a saved plugin that is gone",
    { network: "meshnet" },
    [tailscale],
    null,
    direct("An admin chose Meshnet, but its plugin isn't installed."),
  ],
  [
    "two plugins with a key",
    {},
    [tailscale, plugin("meshnet")],
    null,
    direct("Several networks are ready to use: Tailscale, Meshnet. Choose one."),
  ],
  ["one of two with a key", {}, [tailscale, plugin("meshnet", false)], null, onTailscale()],
  ...["https://paws.example.com", "http://paws.lan:8789", "https://203.0.113.4"].map(
    (url): [string, unknown, NetworkPlugin[], string, ReturnType<typeof direct>] => [
      url,
      {},
      [tailscale],
      url,
      direct(outside + "Choose Tailscale to use it instead."),
    ],
  ),
  ...[
    "http://10.0.0.4:8789",
    "https://172.20.1.1",
    "http://192.168.1.4:8789",
    "https://[fd12::1]",
    "http://paws.tail1234.ts.net",
    "https://100.101.102.103",
  ].map((url): [string, unknown, NetworkPlugin[], string, ReturnType<typeof direct>] => [
    url,
    {},
    [tailscale],
    url,
    onTailscale(),
  ]),
  [
    "a private address that is listed",
    { direct: { private: ["192.168.1.0/24"] } },
    [tailscale],
    "http://192.168.1.4:8789",
    direct(
      "PAWS_RUNNER_ENROLLMENT_URL is in a private network you listed. Choose Tailscale to use it instead.",
    ),
  ],
  [
    "private networks alone",
    { direct: { private: ["10.8.0.0/24"] } },
    [tailscale],
    null,
    onTailscale(),
  ],
])("the network at the start with %s", async (_case, saved, plugins, enrollmentUrl, expected) => {
  const { db, close } = await tempStore();
  const restoreJournal = setJournalSink(() => {});
  try {
    await db.transaction((q) =>
      updateSettingSteps(q, "network.v1", () => JSON.stringify(saved), 1000),
    );
    const active = await createNetworkHost(db, { home: "/paws", secretsDir: "/paws" }).activate(
      db,
      plugins,
      { enrollmentUrl, publicUrl: null },
    );
    expect(active.settings.network).toBe(expected.network);
    expect(active.plugin?.definition.name ?? "direct").toBe(expected.network);
    expect(await active.choose(networkSchema.parse(saved))).toEqual(expected);
  } finally {
    restoreJournal();
    await close();
  }
});
function direct(reason: string) {
  return { network: "direct", reason };
}
function onTailscale(reason = "Tailscale is installed and has its key.") {
  return { network: "tailscale", reason };
}
