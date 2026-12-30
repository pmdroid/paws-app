import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createExeDev,
  createExeDevPackage,
  createExeDevVmPlugin,
} from "../packages/plugin-exe-dev/src/plugin";
import type { Db } from "../src/db";
import {
  createIssueVmDrivers,
  issueVmName,
  pluginVmId,
  recordIssueVmSteps,
  WakeCheckError,
  type ImageVm,
} from "../src/issue-vm";
import { startInstalledPlugins, takeInstalledVms } from "../src/plugin-packages";
import { testOwnVms } from "./vm-providers";
import { isVmProviderError } from "../src/plugins";
import { createFakeBoat, createFakeBootstrap } from "../src/provisioning";
import { fakeBoatPlugin } from "./fake-boat-plugin";
import { createFakeExeDevApi, refusal } from "./fake-exe-dev-api";
import { installPackagedPlugin, packagedPlugin, storePlugin } from "./packaged-plugin";
import { insertWorkItem, withoutForeignKeys } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const isMissing = (error: unknown) => isVmProviderError(error) && error.code === "missing";
const earlier = () =>
  createExeDevVmPlugin(createExeDev({ readToken: () => "exe-dev-key" }), isMissing);

/* Why: The installed copy uses the global fetch, like in a running Paws. */
function exeDevApi() {
  const api = createFakeExeDevApi();
  const spy = spyOn(globalThis, "fetch").mockImplementation(api.fetch as typeof fetch);
  closers.push(() => spy.mockRestore());
  return api;
}

async function installedExeDev(db: Db) {
  await installPackagedPlugin(db, "exe-dev");
  const folder = mkdtempSync(join(tmpdir(), "paws-plugin-exe-dev-"));
  closers.push(() => rmSync(folder, { recursive: true, force: true }));
  const { imageVms, vmProviders } = takeInstalledVms(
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
  expect(vmProviders).toEqual([]);
  if (!imageVms[0]) throw new Error("Paws didn't take the installed copy.");
  return imageVms[0];
}

function driverOf(db: Db, { adapter }: Pick<ImageVm, "adapter">) {
  return createIssueVmDrivers(db, undefined, {
    ...testOwnVms({ exeDev: adapter, boat: fakeBoatPlugin(createFakeBoat()).adapter }),
    readToken: () => "exe-dev-key",
    bootstrap: async () => createFakeBootstrap(),
    clock: { now: Date.now, sleep: async () => undefined },
  })["exe-dev"]!;
}

async function world() {
  const { db, close } = await tempStore();
  closers.push(close);
  await withoutForeignKeys(db);
  await insertWorkItem(db, "PAS-1");
  const id = await db.transaction((q) =>
    recordIssueVmSteps(q, {
      workspaceId: "ws",
      memberUserId: "owner",
      itemId: "PAS-1",
      provider: "exe-dev",
      now: 0,
    }),
  );
  return { db, id, call: { generation: 1, signal: new AbortController().signal } };
}

test("a VM that Paws' earlier copy made sleeps, and the installed copy wakes and deletes it", async () => {
  const { db, id, call } = await world();
  const api = exeDevApi();
  const name = issueVmName(id, "exe-dev");
  await earlier().adapter.create(name, {}, "key");
  await driverOf(db, earlier()).sleep(id, call);

  const driver = driverOf(db, await installedExeDev(db));
  expect(await driver.reconcile(id, call)).toBe("asleep");
  api.share = { status: "public" };
  await expect(driver.wake(id, call)).rejects.toBeInstanceOf(WakeCheckError);
  api.share = { status: "private" };
  await driver.wake(id, call);
  expect(await driver.reconcile(id, call)).toBe("awake");
  api.share = { status: "private", links: [{ token: "t" }] };
  await expect(driver.recheckWake!(id)).rejects.toBeInstanceOf(WakeCheckError);

  await driver.delete(id, call);
  expect([...api.vms]).toEqual([]);
  expect(await driver.reconcile(id, call)).toBe("missing");
  expect([...api.keys]).toEqual(["Bearer exe-dev-key"]);
});

test("a VM that can't be checked stays asleep, so its work isn't lost", async () => {
  const { db, id, call } = await world();
  const api = exeDevApi();
  const name = issueVmName(id, "exe-dev");
  api.vms.set(name, "paused");
  const driver = driverOf(db, await installedExeDev(db));
  api.answer("share", () => refusal("command not allowed", 403));
  const refused = await driver.wake(id, call).catch((error: unknown) => error);
  expect(refused).not.toBeInstanceOf(WakeCheckError);
  expect(String(refused)).toContain('allowed to run "share show"');
  expect(await driver.reconcile(id, call)).toBe("asleep");
  for (const answer of [
    () => refusal("too many requests", 429),
    () => new Response("", { status: 504 }),
    () => Response.error(),
    () => Response.json({ vm_name: name }),
  ]) {
    api.answer("share", answer);
    const failed = await driver.wake(id, call).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(Error);
    expect(failed).not.toBeInstanceOf(WakeCheckError);
    expect(await driver.reconcile(id, call)).toBe("asleep");
  }
  await driver.wake(id, call);
  expect([...api.vms]).toEqual([[name, "running"]]);
});

test("the installed copy finds and deletes a VM whose create was cut off by the switch", async () => {
  const { db, id, call } = await world();
  const api = exeDevApi();
  api.loseCreateReply = true;
  await expect(earlier().adapter.create(issueVmName(id, "exe-dev"), {}, "key")).rejects.toThrow();
  const driver = driverOf(db, await installedExeDev(db));
  expect(await driver.present!(id, call)).toBe(true);
  await driver.delete(id, call);
  expect(await driver.present!(id, call)).toBe(false);
});

test("an incomplete installed exe.dev is not used", () => {
  const readKey = async () => null;
  const plugin = createExeDevPackage({ apiVersion: 1, vm: { readKey, vmId: async () => null } });
  expect(takeInstalledVms({ vmProviders: [plugin] }).imageVms).toEqual([plugin]);
  const adapter = {
    ...plugin.adapter,
    verifyNetwork: undefined,
  } as unknown as typeof plugin.adapter;
  expect(takeInstalledVms({ vmProviders: [{ ...plugin, adapter }] })).toEqual({
    imageVms: [],
    preparedVms: [],
    setupVms: [],
    vmProviders: [],
  });
});

test("an installed exe.dev without a part that Paws needs says so at the start", async () => {
  const { db, close } = await tempStore();
  closers.push(close);
  await packagedPlugin("exe-dev");
  const dist = join(import.meta.dir, "../packages/plugin-exe-dev/dist");
  const source = await Bun.file(join(dist, "plugin.js")).text();
  expect(source).toContain("verifyNetwork");
  const code = new TextEncoder().encode(source.replaceAll("verifyNetwork", "verifyNothing"));
  const manifest = await Bun.file(join(dist, "paws-plugin.json")).json();
  const sha256 = new Bun.CryptoHasher("sha256").update(code).digest("hex");
  await storePlugin(db, { ...manifest, sha256 }, code);

  const folder = mkdtempSync(join(tmpdir(), "paws-plugin-exe-dev-"));
  closers.push(() => rmSync(folder, { recursive: true, force: true }));
  const vmHost = () => ({ readKey: async () => "key", vmId: async () => null });
  const started = await startInstalledPlugins({
    store: db,
    folder,
    off: false,
    vmHost,
  });
  expect(started.vmProviders).toEqual([]);
  expect(started.starts.get(manifest.package)).toMatchObject([
    { problem: expect.stringContaining("lacks verifyNetwork()") },
  ]);
});

test("only the plugin's own code calls exe.dev's API", async () => {
  const root = join(import.meta.dir, "..");
  const callers = [...new Bun.Glob("{src,packages}/**/*.{ts,tsx}").scanSync(root)].filter(
    (file) =>
      !file.includes("node_modules") &&
      !file.includes("/dist/") &&
      readFileSync(join(root, file), "utf8").includes("exe.dev/exec"),
  );
  expect(callers).toEqual(["packages/plugin-exe-dev/src/client.ts"]);
});
