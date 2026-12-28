import { test, expect } from "bun:test";
import { rmSync } from "node:fs";
import { migratedHome, withHomeStore } from "./helpers";
import { localEnv, openLocalPaws } from "./local-paws";
import { installPackagedPlugin } from "./packaged-plugin";
import { startPaws } from "../src/index";
import { join } from "node:path";
import { pawsPaths } from "../src/config";
import { readSecretFile, writeSecretFile } from "../src/credentials";
import { putVmProviderCheckSteps, vmProviderCheckSteps } from "../src/db";
import { networkFor } from "../src/network";

test("a key saved on Tailscale's page joins new VMs, an older key file is left alone, and a switch back to Direct survives restart", async () => {
  const home = await migratedHome();
  const legacy = "tskey-auth-synthetic-fixture";
  try {
    const oldFile = join(pawsPaths(home).secretsDir, "tailscale-authkey");
    writeSecretFile(oldFile, legacy);
    const restart = async () => {
      const instance = await startPaws(localEnv(home));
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
        choices: ["direct"],
        check: { ok: true },
      });
      expect((await plain.request("/api/settings/runner-vm-keys")).status).toBe(404);
    } finally {
      await plain.instance.stop();
    }
    await withHomeStore(home, (db) => installPackagedPlugin(db, "tailscale"));
    const chosen = await restart();
    try {
      expect(chosen.status.network).toMatchObject({
        active: "direct",
        choices: ["direct", "tailscale"],
      });
      const selected = await chosen.request("/api/settings/vm-providers", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ network: "tailscale", direct: { private: [], preview_host: null } }),
      });
      expect(selected.status).toBe(200);
    } finally {
      await chosen.instance.stop();
    }
    const { instance, request, status } = await restart();
    try {
      expect(status.network).toMatchObject({
        active: "tailscale",
        settings: { direct: { private: [], preview_host: null } },
        choices: ["direct", "tailscale"],
      });
      expect(readSecretFile(oldFile)).toBe(legacy);
      expect(await networkFor(instance.store)?.plugin?.join?.configured()).toBe(false);
      const entries = (
        (await (await request("/api/settings/plugins")).json()) as {
          entries: { id: string; revision: number }[];
        }
      ).entries;
      expect(JSON.stringify(entries)).not.toContain(legacy);
      const entry = entries.find((e: { id: string }) => e.id === "network:tailscale")!;
      expect(entry).toMatchObject({
        scope: "installation",
        bindings: [{ id: "credential", version: 0 }],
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
      expect((await bind(0, "invalid")).status).toBe(400);
      expect(await check()).toMatchObject(rejected);
      const updated = await bind(0, "tskey-auth-replacement-fixture");
      expect(updated.status).toBe(200);
      expect(await check()).toBeNull();
      expect(
        await networkFor(instance.store)?.plugin?.join?.credential({
          vmId: "test",
          name: "test",
          provider: "exe-dev",
        }),
      ).toBe("tskey-auth-replacement-fixture");
      expect((await bind(1, "tskey-client-kAbC1CNTRL-s3cr3t")).status).toBe(200);
      await record();
      expect((await bind(2)).status).toBe(200);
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
