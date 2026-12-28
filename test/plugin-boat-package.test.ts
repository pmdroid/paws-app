import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setIssueVmProviderIdSteps, type Db } from "../src/db";
import {
  createIssueVmDrivers,
  issueVmName,
  issueVmProviderVmId,
  pluginVmId,
  recordIssueVmSteps,
  WakeCheckError,
  type PreparedVm,
} from "../src/issue-vm";
import { startInstalledPlugins, takeInstalledVms } from "../src/plugin-packages";
import { createExeDevVmPlugin } from "../packages/plugin-exe-dev/src/plugin";
import { testOwnVms } from "./vm-providers";
import {
  BOAT_ENDPOINT,
  createBoat,
  createBoatPackage,
  createBoatVmPlugin,
} from "../packages/plugin-boat/src/plugin";
import { isVmProviderError } from "../src/plugins";
import { createFakeBootstrap, isProvisioningError, ProvisioningError } from "../src/provisioning";
import { createExeDev } from "../packages/plugin-exe-dev/src/client";
import { BOAT_SANDBOX as SANDBOX, createFakeBoatApi } from "./fake-boat-api";
import { installPackagedPlugin } from "./packaged-plugin";
import { insertWorkItem, withoutForeignKeys } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

/* Why: The installed copy uses the global fetch, like in a running Paws. */
function boatApi() {
  const api = createFakeBoatApi();
  const spy = spyOn(globalThis, "fetch").mockImplementation(api.fetch as typeof fetch);
  closers.push(() => spy.mockRestore());
  return api;
}

async function installedBoat(db: Db) {
  await installPackagedPlugin(db, "boat");
  const folder = mkdtempSync(join(tmpdir(), "paws-plugin-boat-"));
  closers.push(() => rmSync(folder, { recursive: true, force: true }));
  return takeInstalledVms(
    await startInstalledPlugins({
      store: db,
      folder,
      off: false,
      vmHost: (provider) => ({
        readKey: async () => `${provider}-key`,
        vmId: (name) => pluginVmId(db, provider, name),
      }),
    }),
  );
}

function boatDriver(db: Db, plugin: Pick<PreparedVm, "adapter">) {
  const exeDev = createExeDevVmPlugin(createExeDev({ readToken: () => null }), () => false);
  return createIssueVmDrivers(db, undefined, {
    ...testOwnVms({ exeDev: exeDev.adapter, boat: plugin.adapter }),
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

test("a VM that Paws' earlier copy made sleeps, and the installed copy wakes and deletes it", async () => {
  const { db, id } = await world();
  const api = boatApi();
  const earlier = createBoatVmPlugin(
    createBoat({
      readToken: () => "boat-key",
      lookup: (name) => issueVmProviderVmId(db, name),
    }),
    (error) => isProvisioningError(error) && error.code === "missing",
  );
  const call = { generation: 1, signal: new AbortController().signal };
  await boatDriver(db, earlier).sleep(id, call);

  const { preparedVms, vmProviders } = await installedBoat(db);
  expect(preparedVms).toHaveLength(1);
  expect(vmProviders).toEqual([]);
  const driver = boatDriver(db, preparedVms[0]!);
  expect(await driver.reconcile(id, call)).toBe("asleep");
  api.allow = ["192.0.2.1/32"];
  await expect(driver.wake(id, call)).rejects.toThrow("inbound allowlist");
  expect(api.state).toBe("archived");
  api.allow = [];
  await driver.wake(id, call);
  expect(await driver.reconcile(id, call)).toBe("awake");
  api.allow = ["192.0.2.1/32"];
  await expect(driver.recheckWake!(id)).rejects.toBeInstanceOf(WakeCheckError);

  await driver.delete(id, call);
  expect(api.deleted).toBe(true);
  expect(await driver.reconcile(id, call)).toBe("missing");
  expect(await driver.present!(id, call)).toBe(false);
  expect([...api.keys]).toEqual(["Bearer boat-key"]);
});

test("Paws recognises the errors of an installed copy, which has its own error class", async () => {
  const { db, id } = await world();
  const [boat] = (await installedBoat(db)).preparedVms;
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

test("an incomplete installed Boat is not used", () => {
  const plugin = createBoatPackage({
    apiVersion: 1,
    vm: { readKey: async () => null, vmId: async () => null },
  });
  expect(takeInstalledVms({ vmProviders: [plugin] }).preparedVms).toEqual([plugin as PreparedVm]);
  const adapter = { ...plugin.adapter, inspect: undefined };
  expect(takeInstalledVms({ vmProviders: [{ ...plugin, adapter }] })).toEqual({
    imageVms: [],
    preparedVms: [],
    setupVms: [],
    vmProviders: [],
  });
});

test("only the plugin's own code calls Boat's API", async () => {
  const root = join(import.meta.dir, "..");
  const { host, pathname } = new URL(BOAT_ENDPOINT);
  const callers = [...new Bun.Glob("{src,packages}/**/*.{ts,tsx}").scanSync(root)].filter(
    (file) =>
      !file.includes("node_modules") &&
      !file.includes("/dist/") &&
      readFileSync(join(root, file), "utf8").includes(host + pathname),
  );
  expect(callers).toEqual(["packages/plugin-boat/src/client.ts"]);
});
