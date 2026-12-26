import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { insertPluginPackageSteps, setIssueVmProviderIdSteps, type Db } from "../src/db";
import {
  createIssueVmDrivers,
  issueVmName,
  issueVmProviderVmId,
  pluginVmId,
  recordIssueVmSteps,
  WakeCheckError,
} from "../src/issue-vm";
import { startInstalledPlugins, takeInstalledBoat } from "../src/plugin-packages";
import {
  BOAT_ENDPOINT,
  createBoat,
  createBoatVmPlugin,
  createExeDevVmPlugin,
  isVmProviderError,
  type BoatVmPlugin,
} from "../src/plugins";
import {
  createExeDev,
  createFakeBoat,
  createFakeBootstrap,
  isProvisioningError,
  ProvisioningError,
} from "../src/provisioning";
import { fakeBoatPlugin } from "./fake-boat-plugin";
import { packagedPlugin } from "./packaged-plugin";
import { insertWorkItem, withoutForeignKeys } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const SANDBOX = "bx_fixture";
const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

/* Why: The installed copy uses the global fetch, like in a running Paws. */
function boatApi() {
  const api = { state: "ready", deleted: false, allow: [] as string[], keys: new Set<string>() };
  const respond = async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith(BOAT_ENDPOINT)) throw new Error(`Unexpected request to ${url}`);
    api.keys.add(new Headers(init?.headers).get("authorization") ?? "");
    const path = url.slice(BOAT_ENDPOINT.length);
    if (api.deleted) return Response.json({}, { status: 404 });
    if (init?.method === "DELETE") api.deleted = true;
    if (path.endsWith("/stop")) api.state = "archived";
    if (path.endsWith("/resume")) api.state = "ready";
    if (path.endsWith("/commands")) return Response.json({ exitCode: 0, stdout: "", stderr: "" });
    if (path.includes("/network"))
      return Response.json({
        network: { inbound: "boat-only", inboundAllow: api.allow, status: "enforced" },
      });
    return Response.json({ sandbox: { id: SANDBOX, state: api.state } });
  };
  const spy = spyOn(globalThis, "fetch").mockImplementation(respond as typeof fetch);
  closers.push(() => spy.mockRestore());
  return api;
}

async function installedBoat(db: Db) {
  await packagedPlugin("boat");
  const dist = join(import.meta.dir, "../packages/plugin-boat/dist");
  const manifest = await Bun.file(join(dist, "paws-plugin.json")).json();
  const code = await Bun.file(join(dist, "plugin.js")).bytes();
  await db.run((q) =>
    insertPluginPackageSteps(q, {
      package: manifest.package,
      version: manifest.version,
      kind: manifest.kind,
      pluginId: manifest.id,
      manifest,
      integrity: "sha512-test",
      sha256: manifest.sha256,
      code,
      installedBy: "owner",
      installedAt: 0,
    }),
  );
  const folder = mkdtempSync(join(tmpdir(), "paws-plugin-boat-"));
  closers.push(() => rmSync(folder, { recursive: true, force: true }));
  return takeInstalledBoat(
    await startInstalledPlugins({
      store: db,
      folder,
      off: false,
      integrations: {},
      vmHost: (provider) => ({
        readKey: async () => `${provider}-key`,
        vmId: (name) => pluginVmId(db, provider, name),
      }),
    }),
  );
}

function boatDriver(db: Db, plugin: BoatVmPlugin) {
  const exeDev = createExeDevVmPlugin(createExeDev({ readToken: () => null }), () => false);
  return createIssueVmDrivers(db, undefined, {
    exeDevVmAdapter: exeDev.adapter,
    boatVmAdapter: plugin.adapter,
    readToken: () => "boat-key",
    bootstrap: async () => createFakeBootstrap(),
    clock: { now: Date.now, sleep: async () => undefined },
  }).boat!;
}

async function world() {
  const { db, close } = await tempStore();
  closers.push(close);
  await withoutForeignKeys(db);
  await insertWorkItem(db, "PAS-1");
  const id = await db.transaction(function* (q) {
    const vm = yield* recordIssueVmSteps(q, {
      workspaceId: "ws",
      memberUserId: "owner",
      itemId: "PAS-1",
      provider: "boat",
      now: 0,
    });
    yield* setIssueVmProviderIdSteps(q, { id: vm, providerVmId: SANDBOX, now: 0 });
    return vm;
  });
  return { db, id };
}

test("a VM of the bundled copy sleeps, and the installed copy wakes and deletes it", async () => {
  const { db, id } = await world();
  const api = boatApi();
  const bundled = createBoatVmPlugin(
    createBoat({
      readToken: () => "boat-key",
      lookup: (name) => issueVmProviderVmId(db, name),
    }),
    (error) => isProvisioningError(error) && error.code === "missing",
  );
  const call = { generation: 1, signal: new AbortController().signal };
  await boatDriver(db, bundled).sleep(id, call);

  const { boat, vmProviders } = await installedBoat(db);
  expect(boat).not.toBeNull();
  expect(vmProviders).toEqual([]);
  const driver = boatDriver(db, boat!);
  expect(await driver.reconcile(id, call)).toBe("asleep");
  api.allow = ["192.0.2.1/32"];
  await expect(driver.wake(id, call)).rejects.toThrow("inbound allowlist");
  expect(api.state).toBe("archived");
  api.allow = [];
  await driver.wake(id, call);
  expect(await driver.reconcile(id, call)).toBe("awake");
  api.allow = ["192.0.2.1/32"];
  await expect(driver.recheckWake!(id)).rejects.toBeInstanceOf(WakeCheckError);

  // Why: Both directions of the switch: the bundled copy still finds the VM.
  expect(await boatDriver(db, bundled).reconcile(id, call)).toBe("awake");
  await driver.delete(id, call);
  expect(api.deleted).toBe(true);
  expect(await driver.reconcile(id, call)).toBe("missing");
  expect(await driver.present!(id, call)).toBe(false);
  expect([...api.keys]).toEqual(["Bearer boat-key"]);
});

test("Paws recognises the errors of an installed copy, which has its own error class", async () => {
  const { db, id } = await world();
  const { boat } = await installedBoat(db);
  const spy = spyOn(globalThis, "fetch").mockImplementation((async () =>
    Response.json(
      { code: "slow_down" },
      { status: 429, headers: { "retry-after": "7" } },
    )) as never);
  closers.push(() => spy.mockRestore());
  const error = await boat!.adapter.status(issueVmName(id)).catch((caught: unknown) => caught);
  expect(error).not.toBeInstanceOf(ProvisioningError);
  expect(isProvisioningError(error)).toBe(true);
  expect(error).toMatchObject({ code: "rate_limited", status: 429, retryAfterMs: 7000 });
  expect(isVmProviderError(new Error("rate_limited"))).toBe(false);
});

test("a plugin reads only the IDs of its own provider's VMs", async () => {
  const { db, id } = await world();
  expect(await pluginVmId(db, "boat", issueVmName(id))).toBe(SANDBOX);
  expect(await pluginVmId(db, "fake", issueVmName(id))).toBeNull();
  expect(await pluginVmId(db, "boat", "paws-other")).toBeNull();
});

test("an incomplete installed Boat leaves the bundled copy in place", () => {
  const plugin = fakeBoatPlugin(createFakeBoat());
  expect(takeInstalledBoat({ vmProviders: [plugin] }).boat).toBe(plugin);
  const adapter = { ...plugin.adapter, inspect: undefined };
  expect(takeInstalledBoat({ vmProviders: [{ ...plugin, adapter }] })).toEqual({
    boat: null,
    vmProviders: [],
  });
});
