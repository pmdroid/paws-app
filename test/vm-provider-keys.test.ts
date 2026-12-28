import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  pawsPaths,
  readVmProviderToken,
  useSettingsStore,
  writeMemberVmProviderOff,
} from "../src/config";
import { useDatabaseSecrets } from "../src/credentials";
import { claimIssueVmCreateSteps, deletePluginPackageSteps, type Db } from "../src/db";
import {
  createIssueVmBootstrap,
  createIssueVmDrivers,
  createNewVmRunnerRelease,
  createVmPluginHost,
  guardVmBootstrap,
  issueVmName,
  ownVms,
  pluginVmId,
  recordIssueVmSteps,
} from "../src/issue-vm";
import { startInstalledPlugins, takeInstalledVms } from "../src/plugin-packages";
import { createFakeBootstrap } from "../src/provisioning";
import { createFakeBoatApi } from "./fake-boat-api";
import { createFakeExeDevApi } from "./fake-exe-dev-api";
import { tempHome } from "./helpers";
import { installPackagedPlugin } from "./packaged-plugin";
import { tempStore } from "./pglite";
import { insertWorkItem, withoutForeignKeys } from "./pglite-fixtures";
import { pluginPage } from "./plugin-page";
import { workspaceWithRunners } from "./runner-slot-fixture";
import { sectionSettings } from "./saved-settings";

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const PROVIDERS = {
  "exe-dev": () => {
    const api = createFakeExeDevApi();
    return { api, exists: (name: string) => api.vms.has(name) };
  },
  boat: () => {
    const api = createFakeBoatApi();
    api.deleted = true;
    return { api, exists: () => !api.deleted };
  },
};
type Provider = keyof typeof PROVIDERS;

/* Why: The same parts as a running Paws: the packaged plugin, the saved key, the page and the driver. Only the provider and the steps in the guest are made up. */
async function paws<T extends ReturnType<(typeof PROVIDERS)[Provider]>>(
  provider: Provider,
  cloud: T,
) {
  const { db, close } = await tempStore();
  const home = tempHome();
  closers.push(close, () => rmSync(home, { recursive: true, force: true }));
  await withoutForeignKeys(db);
  const settings = await useSettingsStore(home, sectionSettings(db));
  const secrets = await useDatabaseSecrets(db, pawsPaths(home).secretsDir);
  closers.push(
    () => settings.release(),
    () => secrets.close(),
  );
  const { workspace, userId } = await workspaceWithRunners(db);
  await insertWorkItem(db, "PAS-1");
  const fetched = spyOn(globalThis, "fetch").mockImplementation(cloud.api.fetch as typeof fetch);
  closers.push(() => fetched.mockRestore());
  const steps = createFakeBootstrap();

  let folders = 0;
  /* Why: Called again it is the same Paws after a restart. */
  const start = async () => {
    const folder = join(home, `run-${folders++}`);
    mkdirSync(folder);
    const vmHost = createVmPluginHost({
      ...{ store: db, home, source: {}, serverCa: null },
      runnerRelease: createNewVmRunnerRelease({ installed: "1.4.0", latest: async () => null }),
      publicUrl: "https://paws.example.invalid",
      vmId: (id, name) => pluginVmId(db, id, name),
    });
    const { imageVms, preparedVms } = takeInstalledVms(
      await startInstalledPlugins({ store: db, folder, off: false, vmHost }),
    );
    const vms = [...imageVms, ...preparedVms];
    const bootstrap = createIssueVmBootstrap({
      installer: () => "",
      publicUrl: "https://paws.example.invalid",
      runnerControl: async () => true,
      runnerRelease: async () => "1.4.0",
      providers: vms.map(({ definition, adapter }) => ({
        id: definition.name,
        execVm: adapter.exec,
      })),
      bootstrap: steps,
      guardBootstrap: guardVmBootstrap(vms),
    });
    const drivers = createIssueVmDrivers(db, undefined, {
      ...ownVms({ imageVms, preparedVms }),
      readToken: (id) => readVmProviderToken(home, id),
      bootstrap,
      clock: { now: Date.now, sleep: async () => undefined },
    });
    const page = await pluginPage(db, home, workspace.id, () => ({ vms }));
    return { page, bootstrap, driver: drivers[provider]! };
  };
  const record = () =>
    db.transaction(function* (q) {
      const vm = yield* recordIssueVmSteps(q, {
        ...{ workspaceId: workspace.id, memberUserId: userId, itemId: "PAS-1" },
        ...{ provider, now: 0 },
      });
      const claim = { id: vm, generation: 0, deadlineAt: Number.MAX_SAFE_INTEGER, now: 0 };
      expect(yield* claimIssueVmCreateSteps(q, claim)).toEqual({ outcome: "claimed" });
      return vm;
    });
  await installPackagedPlugin(db, provider);
  return { db, home, start, record, steps, ...cloud };
}

const call = () => ({ generation: 1, signal: new AbortController().signal });
const removePackage = (db: Db, provider: Provider) =>
  db.transaction((q) => deletePluginPackageSteps(q, `@pmdroid/paws-plugin-${provider}`));

describe.each(Object.keys(PROVIDERS) as Provider[])("the key of %s", (provider) => {
  const id = `vm-provider:${provider}`;

  test("saved on its page makes the next VM, and stops and deletes it after the provider is off", async () => {
    const world = await paws(provider, PROVIDERS[provider]());
    const { page, driver } = await world.start();
    const vm = await world.record();
    await expect(driver.create(vm, call())).rejects.toThrow();
    expect([...world.api.keys]).toEqual([]);

    expect((await page.bind(id, "page-key")).status).toBe(200);
    await driver.create(vm, call());
    expect(world.exists(issueVmName(vm, provider))).toBe(true);
    expect(world.steps.calls.at(-1)?.step).toBe("startRunner");
    expect([...world.api.keys]).toEqual(["Bearer page-key"]);

    await writeMemberVmProviderOff(world.home, provider, true);
    expect((await page.bind(id, "second-key")).status).toBe(200);
    await driver.sleep(vm, call());
    expect(await driver.reconcile(vm, call())).toBe("asleep");
    await driver.delete(vm, call());
    expect(world.exists(issueVmName(vm, provider))).toBe(false);
    expect([...world.api.keys]).toEqual(["Bearer page-key", "Bearer second-key"]);
  });

  test("and its values are still there after the plugin was removed and installed again", async () => {
    const world = await paws(provider, PROVIDERS[provider]());
    const values = provider === "boat" ? { snapshot: "bsh_1" } : { exeDevStandalone: true };
    const { page } = await world.start();
    expect((await page.save(id, values)).status).toBe(200);
    expect((await page.bind(id, "page-key")).status).toBe(200);
    await removePackage(world.db, provider);
    expect(await (await world.start()).page.entry(id)).toBeUndefined();

    await installPackagedPlugin(world.db, provider);
    const again = await world.start();
    expect(await again.page.entry(id)).toMatchObject({
      workspace: values,
      bindings: [{ id: "token", version: 1 }],
    });
    await again.driver.create(await world.record(), call());
    expect([...world.api.keys]).toEqual(["Bearer page-key"]);
  });
});

test("a Boat VM with an open firewall gets no runner, also when Paws restarts while it starts", async () => {
  const world = await paws("boat", PROVIDERS.boat());
  const { page, driver, bootstrap } = await world.start();
  await page.bind("vm-provider:boat", "page-key");
  const vm = await world.record();
  world.api.allow = ["192.0.2.1/32"];
  await expect(driver.create(vm, call())).rejects.toThrow("could not close inbound access");
  expect(world.steps.calls).toEqual([]);

  world.api.allow = [];
  const name = issueVmName(vm, "boat");
  await (await bootstrap("boat")).startInstall(name, "fixture");
  expect(world.steps.calls.map(({ step }) => step)).toEqual(["startInstall"]);

  const resumed = await (await world.start()).bootstrap("boat");
  world.api.allow = ["192.0.2.1/32"];
  for (const step of [
    () => resumed.installStatus(name),
    () => resumed.stageToken(name, "fixture"),
    () => resumed.enroll(name),
    () => resumed.startRunner(name),
  ])
    await expect(step()).rejects.toThrow("inbound allowlist");
  expect(world.steps.calls.map(({ step }) => step)).toEqual(["startInstall"]);
  world.api.allow = [];
  await resumed.startRunner(name);
  expect(world.steps.calls.at(-1)?.step).toBe("startRunner");

  await removePackage(world.db, "boat");
  const withoutPlugin = guardVmBootstrap([]);
  await expect(withoutPlugin("boat", name, async () => "ran")).rejects.toThrow("missing");
});
