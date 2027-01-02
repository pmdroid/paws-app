import { TEST_AGENTS } from "./agent-facts";
import { rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { FakeClock, type WorkItemState } from "../src/core";
import { askSteps, questionEffects } from "../src/loop";
import { answerPg } from "./questions";
import { runAgent } from "../src/acp";
import { startInstalledPlugins } from "../src/plugin-packages";
import { useSettingsStore, vmProviderTokenPath } from "../src/config";
import { writeSecretFile } from "../src/credentials";
import { tempHome } from "./helpers";
import { fakeBoatAdapter } from "./fake-boat-plugin";
import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { alertKind, readAlerts } from "../src/alerts";
import {
  insertQueuedItem,
  insertPluginPackageSteps,
  clearSyncCursorSteps,
  postgresDb,
  getWorkItemSteps,
  holdIssueVmProviderSteps,
  hasLiveIssueVm,
  issueVmsInUseSteps,
  latestItemIssueVmSteps,
  listItemHolds,
  listIssueVmOversizeSteps,
  saveIssueVmSpendSettingsSteps,
  schedulerRunnerSlotsSteps,
  setIssueVmRunnerSteps,
  type Db,
  type IssueVm,
  type Q,
  recordRunnerSignInsSteps,
} from "../src/db";
import {
  canCreateIssueVmSteps,
  buildIssueVmProviders,
  createFakeIssueVmDriver,
  issueVmDriverProblem,
  WakeCheckError,
  handleIssueVmGrantRequest,
  enabledIssueVmProviders,
  createIssueVmDrivers,
  createVmSnapshots,
  createIssueVmLifecycle,
  createIssueVmSweep,
  issueVmPlacementSteps,
  itemIssueVmAttemptsSteps,
  issueVmHourlyUsd,
  issueVmSpendSteps,
  issueVmName,
  markIssueVmAwakeSteps,
  recordIssueVmSteps,
  issueVmSizes,
  ISSUE_VM_DELETE_SLOW_RETRY_MS,
  type IssueVmDrivers,
} from "../src/issue-vm";
import { startupPluginSettingsSteps } from "../src/plugin-settings";
import { fakeVmProvider } from "./fake-vm-provider";
import { createExeDevVmPlugin, exeDevVmDefinition } from "../packages/plugin-exe-dev/src/plugin";
import { boatVmDefinition, TEST_VMS, testOwnVms } from "./vm-providers";
import { boatCatalogue } from "../packages/plugin-boat/src/catalogue";
import { type PluginSettingsDeclaration, type VmProviderPlugin } from "../src/plugins";
import { setJournalSink } from "../src/journal";
import {
  createFakeBoat,
  createFakeBootstrap,
  ProvisioningError,
  isProvisioningError,
} from "../src/provisioning";
import { createFakeExeDev } from "./fake-exe-dev";
import { createExeDev } from "../packages/plugin-exe-dev/src/client";
import type { RepositoryVm } from "../src/repository-config";
import { workspaceDispatchPg } from "./fake-workspace";
import { insertWorkItem, seed, withoutForeignKeys } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { issueVmRunnersSignedOut } from "./issue-vm-sign-ins";
import { savePluginValues } from "./plugin-values";
import { sectionSettings } from "./saved-settings";

const GIB = 1024 ** 3;
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const runner = (id: string) => (q: Q) =>
  q.orm.insert(q.t.runner).values({
    isolation: "issue_vm",
    id,
    workspaceId: "ws",
    ownerUserId: "owner",
    name: id,
    status: "active",
    createdAt: 0,
    lastSeenAt: Date.now(),
    tokenHash: `${id}-token-hash`,
  });

async function world() {
  const { db, close } = await tempStore();
  closers.push(close);
  await withoutForeignKeys(db);
  await insertWorkItem(db, "PAS-1");
  await seed(db, runner("runner"));
  return db;
}

function vmHost(db: Db, cpuCount = 16) {
  return seed(
    db,
    runner("host"),
    (q) =>
      q.orm
        .insert(q.t.runnerHostStatus)
        .values({ runnerId: "host", cpuCount, memoryTotalBytes: 64 * GIB, reportedAt: 0 }),
    (q) => q.orm.insert(q.t.vmHost).values({ runnerId: "host", updatedAt: 0, updatedBy: "owner" }),
  );
}

const none = { kind: "none" as const };

const repository = (cpus: number, memory_gb: number, disk_gb?: number) => ({
  kind: "repository" as const,
  source: {
    name: "acme/web",
    read: () => ({ resources: { cpus, memory_gb, disk_gb }, packages: [] }),
  },
});

const tick = (db: Db, drivers: IssueVmDrivers, request?: ReturnType<typeof repository>) =>
  workspaceDispatchPg(db, {
    now: Date.now(),
    issueVm: (q: Q, itemId: string) =>
      issueVmPlacementSteps(q, {
        workspaceId: "ws",
        memberUserId: "owner",
        itemId,
        repository: request ?? none,
        providers: Object.keys(drivers) as (keyof IssueVmDrivers)[],
        now: Date.now(),
      }),
  });

const vms = (db: Db) =>
  db.run((q) => q.all(q.orm.select().from(q.t.issueVm).orderBy(q.t.issueVm.id))) as Promise<
    IssueVm[]
  >;

const hold = (blocker: string) => [
  { itemId: "PAS-1", reason: "slot" as const, blockers: [blocker] },
];

const setState = (db: Db, state: WorkItemState) =>
  seed(db, (q) => q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, "PAS-1")));

const exeDevAdapter = (exeDev: ReturnType<typeof createExeDev>) =>
  createExeDevVmPlugin(exeDev, (error) => isProvisioningError(error) && error.code === "missing")
    .adapter;

function cloud(bootstrap = createFakeBootstrap(), boat = createFakeBoat()) {
  const exeDev = createFakeExeDev();
  return {
    exeDev,
    boat,
    ...testOwnVms({ exeDev: exeDevAdapter(exeDev), boat: fakeBoatAdapter(boat) }),
    readToken: () => "fake-key",
    bootstrap: async () => bootstrap,
    clock: { now: Date.now, sleep: async () => undefined },
  };
}

test("production startup builds the VM-host and all cloud drivers", async () => {
  const db = await world();
  expect(Object.keys(createIssueVmDrivers(db, undefined, cloud()))).toEqual([
    "host",
    "exe-dev",
    "boat",
  ]);
  // Why: A new Paws has no VM plugin, and work still runs on its own KVM machine.
  expect(
    Object.keys(
      createIssueVmDrivers(db, undefined, { ...cloud(), remoteVms: [], preparedVms: [] }),
    ),
  ).toEqual(["host"]);
  const host = createFakeIssueVmDriver();
  expect(createIssueVmDrivers(db, { host }, cloud())).toEqual({ host });
});

test("plugin drivers verify inbound access and memory-only homes before reusing a VM", async () => {
  const db = await world();
  await member(db);
  const { plugin } = fakeVmProvider();
  const adapter = { ...plugin.adapter };
  const vm = { label: "Test", namePrefix: "demo-" };
  const provider = {
    ...plugin,
    definition: { ...plugin.definition, vm },
    catalogue: boatCatalogue,
    adapter,
  };
  const setup = cloud();
  const bootstrap = createFakeBootstrap();
  const drivers = (p: VmProviderPlugin) =>
    createIssueVmDrivers(db, undefined, {
      ...setup,
      installed: { providers: [p], bootstrap: async () => bootstrap },
    });
  const unsafe = {
    ...provider,
    adapter: { ...plugin.adapter, verifyNetwork: undefined },
  } as unknown as VmProviderPlugin;
  expect(issueVmDriverProblem(unsafe)).toContain("firewall");
  expect(drivers(unsafe).fake).toBeUndefined();
  const words = { stages: { booting: "The fake starts the VM" } };
  expect(drivers({ ...provider, words }).fake?.words).toEqual(words);
  const driver = drivers(provider).fake!;
  const id = await db.transaction((q) =>
    recordIssueVmSteps(q, {
      workspaceId: "ws",
      memberUserId: "owner",
      itemId: "PAS-1",
      provider: "fake",
      registry: { resolveInstalled: () => provider },
      now: Date.now(),
    }),
  );
  const name = "demo-" + id.toLowerCase();
  bootstrap.installed.add(name);
  await createIssueVmLifecycle(db, { drivers: { fake: driver } }).sweep();
  expect((await vms(db))[0]).toMatchObject({
    state: "awake",
    providerVmId: name,
    provisionedSize: { vcpus: 4, memoryGb: 8, diskGb: 51 },
  });
  const call = { generation: 1, signal: new AbortController().signal };
  await driver.sleep(id, call);
  expect(await driver.reconcile(id, call)).toBe("asleep");
  await driver.wake(id, call);
  expect(await driver.reconcile(id, call)).toBe("awake");
  adapter.exec = async () => ({ exitCode: 1, stdout: "", stderr: "" });
  await expect(driver.recheckWake!(id)).rejects.toBeInstanceOf(WakeCheckError);
  adapter.verifyNetwork = async () => {
    throw new Error("no readback");
  };
  await expect(driver.wake(id, call)).rejects.toBeInstanceOf(WakeCheckError);
  await driver.delete(id, call);
  expect(await driver.reconcile(id, call)).toBe("missing");
});

test("an exe.dev VM wakes although exe.dev offers no inbound check, but not without memory-only homes", async () => {
  const setup = cloud();
  const driver = createIssueVmDrivers(await world(), undefined, setup)["exe-dev"]!;
  const id = "01KDC0000000000000000000AA";
  const name = `paws-iv-${id.toLowerCase()}`;
  setup.exeDev.addVm(name, { status: "paused" });
  let exitCode = 0;
  setup.exeDev.scriptExec(name, /[^]/, () => ({ exitCode }));
  const call = { generation: 1, signal: new AbortController().signal };
  await driver.wake(id, call);
  expect(await driver.reconcile(id, call)).toBe("awake");
  exitCode = 1;
  await expect(driver.recheckWake!(id)).rejects.toBeInstanceOf(WakeCheckError);
});

test("with a VM host on, an item waits for its VM, runs in it and sleeps on awaiting_input", async () => {
  const db = await world();
  await vmHost(db);
  const driver = createFakeIssueVmDriver();
  const drivers = { host: driver };
  const sweep = createIssueVmSweep(db, { drivers });
  const created = hold("Waiting for its issue VM to be created");

  expect(await tick(db, drivers)).toEqual([]);
  expect(await listItemHolds(db)).toEqual(created);
  expect(await tick(db, drivers)).toEqual([]);
  expect(await listItemHolds(db)).toEqual(created);
  const [vm, ...others] = await vms(db);
  expect(others).toEqual([]);
  expect(vm).toMatchObject({ provider: "host", hostRunnerId: "host", state: "creating" });

  await sweep();
  await db.run((q) => setIssueVmRunnerSteps(q, { id: vm!.id, runnerId: "vm-runner" }));
  expect(await tick(db, drivers)).toEqual(["PAS-1"]);
  expect(await listItemHolds(db)).toEqual([]);
  const placed = await db.run((q) => schedulerRunnerSlotsSteps(q, Date.now()));
  expect(placed.map((row) => row.runnerId)).toEqual(["vm-runner"]);

  await setState(db, "running");
  await sweep();
  expect((await vms(db))[0]).toMatchObject({ state: "awake", want: "awake" });

  await issueVmRunnersSignedOut(db, Date.now());
  await setState(db, "awaiting_input");
  await sweep();
  expect((await vms(db))[0]).toMatchObject({ state: "asleep", want: "asleep" });
  expect(driver.calls.map((call) => call.op)).toEqual(["create", "sleep"]);

  await setState(db, "running");
  await sweep();
  expect((await vms(db))[0]).toMatchObject({ state: "awake", want: "awake" });
});

test("a queued question releases admission, sleeps its VM after five minutes and wakes it on Retry", async () => {
  const { db, close } = await tempStore();
  closers.push(close);
  await withoutForeignKeys(db);
  const item = await insertQueuedItem(db, { id: "PAS-1", sessionKey: "before-work" });
  await vmHost(db);
  const driver = createFakeIssueVmDriver();
  const drivers = { host: driver };
  await tick(db, drivers);
  const clock = new FakeClock(Date.now());
  const sweep = () => createIssueVmSweep(db, { drivers, now: () => clock.now() })();
  await sweep();
  const [vm] = await vms(db);
  await db.run((q) => setIssueVmRunnerSteps(q, { id: vm!.id, runnerId: "vm-runner" }));
  await issueVmRunnersSignedOut(db, clock.now());
  const sessionId = item.sessionId;
  await db.transaction((q) =>
    askSteps(q, { itemId: item.id, sessionId, runId: null }, "agent", "Which color?", {
      reason: "agent_question",
      options: ["Retry", "Stop"],
      now: clock.now(),
    }),
  );
  expect((await db.run((q) => getWorkItemSteps(q, item.id)))?.state).toBe("awaiting_input");
  await insertQueuedItem(db, { id: "PAS-2", sessionKey: "other-work" });
  expect(await workspaceDispatchPg(db, { now: clock.now(), ownerCap: 1 })).toEqual(["PAS-2"]);
  clock.advance(299_999);
  await sweep();
  expect((await vms(db))[0]?.state).toBe("awake");
  clock.advance(1);
  await sweep();
  expect((await vms(db))[0]?.state).toBe("asleep");
  const now = clock.now();
  expect(
    (
      await answerPg(
        db,
        { sessionId, deliveryId: "reply", body: "Retry", answeredBy: "owner", now },
        questionEffects(db, { now }),
      )
    ).status,
  ).toBe("answered");
  expect((await db.run((q) => getWorkItemSteps(q, item.id)))?.state).toBe("queued");
  await tick(db, drivers);
  await sweep();
  expect((await vms(db))[0]).toMatchObject({ id: vm!.id, state: "awake" });
  expect(driver.calls.map((call) => call.op)).toEqual(["create", "sleep", "wake"]);
});

test("an item that waits for an answer keeps its VM awake for five minutes", async () => {
  const db = await world();
  await vmHost(db);
  const driver = createFakeIssueVmDriver();
  const drivers = { host: driver };
  let now = Date.now();
  // Why: A new sweep each time stands for a Paws that restarted.
  const sweep = () => createIssueVmSweep(db, { drivers, now: () => now })();
  await tick(db, drivers);
  const [vm] = await vms(db);
  await sweep();
  await db.run((q) => setIssueVmRunnerSteps(q, { id: vm!.id, runnerId: "vm-runner" }));
  await issueVmRunnersSignedOut(db, now);
  let version = 100;
  const moved = async (fromState: WorkItemState, toState: WorkItemState) => {
    await seed(db, (q) =>
      q.orm.insert(q.t.workItemEvent).values({
        ...{ itemId: "PAS-1", version: version++, at: now, fromState, toState, event: "test" },
      }),
    );
    await setState(db, toState);
  };
  const minutes = (count: number) => (now += count * 60_000);
  const ops = () => driver.calls.map((call) => call.op);

  await moved("queued", "running");
  minutes(20);
  await moved("running", "awaiting_input");
  await sweep();
  minutes(1);
  await sweep();
  expect((await vms(db))[0]).toMatchObject({ state: "awake", want: "awake" });
  await moved("awaiting_input", "running");
  minutes(10);
  await moved("running", "awaiting_input");
  minutes(4);
  await moved("awaiting_input", "awaiting_input");
  await sweep();
  expect(ops()).toEqual(["create"]);
  minutes(1);
  await sweep();
  expect((await vms(db))[0]).toMatchObject({ state: "asleep", want: "asleep" });
  expect(ops()).toEqual(["create", "sleep"]);
  await moved("awaiting_input", "running");
  await sweep();
  expect((await vms(db))[0]).toMatchObject({ state: "awake", want: "awake" });
  await moved("running", "awaiting_input");
  await sweep();
  expect((await vms(db))[0]).toMatchObject({ state: "awake", want: "awake" });
  await moved("awaiting_input", "cancelled");
  await sweep();
  expect((await vms(db))[0]).toMatchObject({ state: "asleep", want: "asleep" });
});

test("a question asked before the item's VM was made starts no VM", async () => {
  const db = await world();
  await vmHost(db);
  const driver = createFakeIssueVmDriver();
  await tick(db, { host: driver });
  expect((await vms(db))[0]).toMatchObject({ state: "creating", want: "awake" });
  await seed(db, (q) =>
    q.orm.insert(q.t.workItemEvent).values({
      ...{ itemId: "PAS-1", version: 100, at: Date.now(), event: "test" },
      ...{ fromState: "queued", toState: "awaiting_input" },
    }),
  );
  await setState(db, "awaiting_input");
  await createIssueVmSweep(db, { drivers: { host: driver } })();
  expect(driver.calls).toEqual([]);
});

test("Stop keeps the guest available for checkpoint and confirmed teardown, and it sleeps on a heartbeat from after both", async () => {
  const db = await world();
  await vmHost(db);
  const drivers = { host: createFakeIssueVmDriver() };
  const sweep = createIssueVmSweep(db, { drivers });
  await tick(db, drivers);
  await sweep();
  const [vm] = await vms(db);
  await db.run((q) => setIssueVmRunnerSteps(q, { id: vm!.id, runnerId: "runner" }));
  await seed(db, (q) =>
    q.orm.insert(q.t.runnerWork).values({
      runId: "run",
      runnerId: "runner",
      workspaceId: "ws",
      generation: 1,
      runnerFence: 1,
      commandId: "command",
      leaseUntil: Date.now() + 60_000,
    }),
  );
  const ended = Date.now();
  const beat = (at: number, left: string[] = []) =>
    db.run((q) => recordRunnerSignInsSteps(q, "runner", left, at));
  await beat(ended - 1);
  await setState(db, "cancelled");
  await sweep();
  expect((await vms(db))[0]).toMatchObject({ state: "awake", want: "awake" });
  await seed(db, (q) => q.orm.update(q.t.runnerWork).set({ endedAt: ended }));
  await sweep();
  expect((await vms(db))[0]).toMatchObject({ state: "awake", want: "awake" });
  await seed(db, (q) => q.orm.update(q.t.runnerWork).set({ teardownConfirmedAt: ended }));
  await sweep();
  expect((await vms(db))[0]).toMatchObject({ state: "awake", want: "asleep", operation: null });
  await beat(ended, ["binding-1/.claude/.credentials.json"]);
  await sweep();
  expect((await vms(db))[0]).toMatchObject({ state: "awake", want: "asleep", operation: null });
  await beat(ended + 1, ["binding-1/.claude/.credentials.json"]);
  await sweep();
  expect((await vms(db))[0]).toMatchObject({ state: "awake", want: "asleep", operation: null });
  expect(drivers.host.calls.map((call) => call.op)).toEqual(["create"]);
  await beat(ended + 2);
  await sweep();
  expect((await vms(db))[0]).toMatchObject({ state: "asleep", want: "asleep" });
});

const member = (db: Db) =>
  seed(
    db,
    (q) =>
      q.orm.insert(q.t.workspaceUser).values({
        id: "owner",
        linearUserId: "owner",
        name: "Owner",
        email: "o@example.invalid",
      }),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId: "ws",
        userId: "owner",
        role: "member",
        source: "linear",
        active: 1,
        checkedAt: 0,
      }),
  );

test.each([
  [undefined, 25],
  [12, 25],
  [39.5, 40],
  [40, 40],
  [1000, 1000],
])("exe.dev provisions disk_gb %s as %i GB and records the price", async (requested, diskGb) => {
  const db = await world();
  await member(db);
  const options = cloud();
  const drivers = { "exe-dev": createIssueVmDrivers(db, undefined, options)["exe-dev"]! };
  await tick(db, drivers, repository(3, 5, requested));
  const hourlyUsd = 0.21 + ((diskGb - 25) * 0.08) / 730.5;
  expect(issueVmHourlyUsd((await vms(db))[0]!, TEST_VMS)).toBeCloseTo(hourlyUsd, 12);
  await createIssueVmSweep(db, { drivers })();
  expect((await vms(db))[0]).toMatchObject({
    provider: "exe-dev",
    state: "awake",
    provisionedSize: { vcpus: 4, memoryGb: 8, diskGb },
  });
  const create = options.exeDev.calls.find((call) => call.operation === "createVm");
  expect(create?.command).toEndWith(`--cpu=4 --disk=${diskGb}GB --memory=8GB`);
  const [interval] = await db.run((q) => q.all(q.orm.select().from(q.t.issueVmAwake)));
  expect(interval?.hourlyUsd).toBeCloseTo(hourlyUsd, 12);
  if (requested === undefined)
    expect(issueVmSizes(TEST_VMS)["exe-dev"]?.[2]?.stoppedHourlyUsd).toBeCloseTo(
      (25 * 0.08) / 730.5,
      12,
    );
});

const imageCases: ("off" | "enabled" | "fallback" | "install failure")[] = [
  "off",
  "enabled",
  "fallback",
  "install failure",
];
test.each(imageCases)("exe.dev plugin runner image outcome=%s", async (scenario) => {
  const db = await world();
  await member(db);
  const standalone = scenario === "fallback";
  await savePluginValues(db, exeDevVmDefinition, null, {
    exeDevImage: scenario !== "off",
    exeDevStandalone: standalone,
  });
  const release = "3.4.5";
  const bootstrap = createFakeBootstrap({ runnerVersion: release });
  const options = cloud(bootstrap);
  const drivers = { "exe-dev": createIssueVmDrivers(db, undefined, options)["exe-dev"]! };
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  closers.push(async () => restore());
  if (scenario === "fallback") options.exeDev.fail("createVm", "missing");
  if (scenario === "install failure") bootstrap.fail("startInstall", "fixture install error");
  await tick(db, drivers);
  await createIssueVmSweep(db, { drivers })();
  const [vm] = await vms(db);
  const name = issueVmName(vm!.id, "exe-dev");
  const expected = `new --name=${name} --cpu=4 --disk=25GB`;
  const create = options.exeDev.calls.flatMap((call) =>
    call.operation === "createVm" ? [call.command] : [],
  );
  const useImage = scenario !== "off";
  const flags = `--memory=8GB${standalone ? " --standalone" : ""}`;
  expect(create).toEqual([
    `${expected}${useImage ? ` --image=ghcr.io/pmdroid/paws-runner-vm:${release}` : ""} ${flags}`,
    ...(scenario === "fallback" ? [`${expected} ${flags}`] : []),
  ]);
  expect(lines.filter((line) => line.includes("issue_vm_image_fallback"))).toEqual(
    scenario === "fallback"
      ? [
          expect.stringContaining(
            `issue_vm_image_fallback vm=${name} version=${release} reason=missing`,
          ),
        ]
      : [],
  );
  const created = lines.filter((line) => line.includes("issue_vm_created"));
  if (scenario === "install failure") {
    expect(created).toEqual([]);
    expect(bootstrap.calls.map((call) => call.step)).toEqual(["startInstall"]);
    return;
  }
  const image = scenario === "enabled" ? "yes" : "no";
  expect(created).toEqual([
    expect.stringMatching(new RegExp(`^issue_vm_created vm=${name} image=${image} ms=[0-9]+$`)),
  ]);
  expect(vm?.state).toBe("awake");
  expect(bootstrap.calls.map((call) => call.step)).toEqual([
    "startInstall",
    "installStatus",
    "installStatus",
    "stageToken",
    "joinNetwork",
    "enroll",
    "startRunner",
  ]);
});

test("a standalone refusal fails issue VM creation without trying pool placement", async () => {
  const db = await world();
  await member(db);
  await savePluginValues(db, exeDevVmDefinition, null, {
    exeDevImage: true,
    exeDevStandalone: true,
  });
  const bootstrap = createFakeBootstrap({ runnerVersion: "3.4.5" });
  const attempts: string[] = [];
  const exeDev = createExeDev({
    readToken: () => "fake-token",
    fetch: async (_url, init) => {
      attempts.push(String(init.body));
      return Response.json({ error: "standalone VMs require team approval" }, { status: 422 });
    },
  });
  const drivers = {
    "exe-dev": createIssueVmDrivers(db, undefined, {
      ...cloud(bootstrap),
      ...testOwnVms({ exeDev: exeDevAdapter(exeDev), boat: fakeBoatAdapter(createFakeBoat()) }),
    })["exe-dev"]!,
  };
  await tick(db, drivers);
  await createIssueVmSweep(db, { drivers })();
  const [vm] = await vms(db);
  expect(vm?.state).toBe("failed");
  expect(vm?.failure).toContain(
    "standalone VMs require team approval. Turn off standalone issue VMs in Settings, or ask exe.dev to enable them for your team.",
  );
  const creates = attempts.filter((command) => command.startsWith("new "));
  expect(creates).toHaveLength(2);
  expect(creates.every((command) => command.endsWith(" --standalone"))).toBe(true);
  expect(bootstrap.calls).toEqual([]);
});

test("exe.dev plugin refusal holds the provider", async () => {
  const db = await world();
  await member(db);
  const exeDev = createExeDev({
    readToken: () => "fake-token",
    fetch: async () => Response.json({ error: "fixture key rejected" }, { status: 401 }),
  });
  const drivers = {
    "exe-dev": createIssueVmDrivers(db, undefined, {
      ...cloud(),
      ...testOwnVms({ exeDev: exeDevAdapter(exeDev), boat: fakeBoatAdapter(createFakeBoat()) }),
    })["exe-dev"]!,
  };
  await tick(db, drivers);
  await createIssueVmSweep(db, { drivers })();
  expect((await vms(db))[0]?.state).toBe("failed");
  expect(await readAlerts(db, Date.now(), undefined, "ws")).toContainEqual(
    expect.objectContaining({
      id: "issue_vm_provider_refused:exe-dev",
      title: "exe-dev refused to create issue VMs with HTTP 401",
    }),
  );
});

test("reconcile a lost exe.dev response after rebuilding the plugin driver", async () => {
  const db = await world();
  await member(db);
  const options = cloud();
  const provider = options.exeDev;
  const originalCreate = provider.createVm.bind(provider);
  const persisted = Promise.withResolvers<string>();
  const response = Promise.withResolvers<never>();
  provider.createVm = async (...args) => {
    const vm = await originalCreate(...args);
    persisted.resolve(vm.name);
    return response.promise;
  };
  let seen: string | undefined;
  const originalGet = provider.getVm.bind(provider);
  provider.getVm = async (name) => {
    seen = name;
    return originalGet(name);
  };
  const first = {
    "exe-dev": createIssueVmDrivers(db, undefined, options)["exe-dev"]!,
  };
  await tick(db, first);
  const before = createIssueVmLifecycle(db, { drivers: first });
  const creating = before.sweep();
  const name = await persisted.promise;
  await before.stop();
  response.reject(new ProvisioningError("createVm", "timeout", "fixture lost the response"));
  await creating;
  expect((await vms(db))[0]).toMatchObject({ state: "unknown", runnerId: null });
  const after = {
    "exe-dev": createIssueVmDrivers(db, undefined, {
      ...options,
      ...testOwnVms({ exeDev: exeDevAdapter(provider), boat: fakeBoatAdapter(createFakeBoat()) }),
    })["exe-dev"]!,
  };
  await createIssueVmSweep(db, { drivers: after })();
  expect(seen).toBe(name);
  expect(provider.calls.filter((call) => call.operation === "createVm")).toHaveLength(1);
  expect((await vms(db))[0]).toMatchObject({ state: "failed", runnerId: null });
  const bootstrap = await options.bootstrap();
  expect(bootstrap.calls).toEqual([]);
});

test("exe.dev reports its 1000 GB disk limit for an oversized VM", async () => {
  const db = await world();
  await tick(db, { "exe-dev": createFakeIssueVmDriver() }, repository(33, 64, 40));
  expect(await listItemHolds(db)).toEqual(hold(expect.stringContaining("largest: 32/64/1000")));
  expect(await vms(db)).toEqual([]);
});

test("boat refuses a request above its largest disk", async () => {
  const db = await world();
  await tick(db, { boat: createFakeIssueVmDriver() }, repository(2, 4, 300));
  expect(await listItemHolds(db)).toEqual(hold(expect.stringContaining("largest: 16/32/251")));
  expect(await vms(db)).toEqual([]);
});

test.each([
  ["and snapshot", "paws-base"],
  ["and no snapshot", null],
])(
  "with a boat key %s, an item creates a boat issue VM and runs on it",
  async (_, boatSnapshot) => {
    const db = await world();
    await member(db);
    if (boatSnapshot)
      await savePluginValues(db, boatVmDefinition, "ws", { snapshot: boatSnapshot });
    const options = cloud();
    const drivers = { boat: createIssueVmDrivers(db, undefined, options).boat! };
    const sweep = createIssueVmSweep(db, { drivers });
    expect(await tick(db, drivers, repository(4, 8, 40))).toEqual([]);
    expect(await listItemHolds(db)).toEqual(hold("Waiting for its issue VM to be created"));
    await sweep();
    const [vm, ...others] = await vms(db);
    expect(others).toEqual([]);
    const name = `paws-${vm!.id.toLowerCase()}`;
    expect(vm).toMatchObject({ provider: "boat", state: "awake", runnerId: `runner-${name}` });
    expect(options.boat.sandboxes.get(name)).toMatchObject({
      from: boatSnapshot,
      state: "ready",
      size: { cpu: 4, memoryGb: 8 },
    });
    expect(vm?.provisionedSize).toEqual({ vcpus: 4, memoryGb: 8, diskGb: 51 });
    const [interval] = await db.run((q) => q.all(q.orm.select().from(q.t.issueVmAwake)));
    expect(interval?.hourlyUsd).toBe(0.036);
    expect((vm as IssueVm & { providerVmId: string }).providerVmId).toBe(
      options.boat.sandboxes.get(name)!.id,
    );
    const enrollments = await db.run((q) => q.all(q.orm.select().from(q.t.runnerEnrollment)));
    expect(enrollments.map((row) => [row.issueVmId, row.userId])).toEqual([[vm!.id, "owner"]]);

    expect(await tick(db, drivers)).toEqual(["PAS-1"]);
    const placed = await db.run((q) => schedulerRunnerSlotsSteps(q, Date.now()));
    expect(placed.map((row) => row.runnerId)).toEqual([`runner-${name}`]);
  },
);

async function failedSetup(readFails = false) {
  const provider = "boat" as const;
  const db = await world();
  await member(db);
  const tail = "E: Unable to locate package foo";
  const bootstrap = createFakeBootstrap({ installLogTail: tail });
  bootstrap.scriptInstallStatus("failed");
  if (readFails) bootstrap.fail("installFailure", "could not read journal");
  const options = cloud(bootstrap);
  const drivers = { [provider]: createIssueVmDrivers(db, undefined, options)[provider]! };
  const sweep = createIssueVmSweep(db, { drivers });
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  closers.push(async () => restore());
  expect(await tick(db, drivers)).toEqual([]);
  await sweep();
  const [failed, ...others] = await vms(db);
  expect(others).toEqual([]);
  expect(failed).toMatchObject({ state: "failed", runnerId: null, operation: null });
  const name = `paws-${failed!.id.toLowerCase()}`;
  const failure = `The runner install on ${name} failed${readFails ? "." : `: ${tail}`}`;
  expect(failed!.failure).toBe(failure);
  expect(failed!.deletedAt).not.toBeNull();
  const machines = options.boat.sandboxes;
  expect(machines.has(name)).toBe(false);
  expect(lines.find((line) => line.startsWith(`issue_vm_failed vm=${failed!.id}`))).toContain(
    `reason=${JSON.stringify(failure)}`,
  );
  expect(lines.filter((line) => line.includes("could not read journal"))).toHaveLength(
    readFails ? 1 : 0,
  );
  expect(lines.some((line) => line.startsWith("issue_vm_replaced"))).toBe(false);
  const inUse = await db.run((q) =>
    issueVmsInUseSteps(q, { workspaceId: "ws", memberUserId: "owner" }),
  );
  expect(inUse).toBe(0);
  return { db, drivers, sweep };
}

test("a boat issue VM whose install fails is failed and deleted, frees its quota, and placement gives the item another VM", async () => {
  const { db, drivers, sweep } = await failedSetup();
  expect(await tick(db, drivers)).toEqual([]);
  expect(await listItemHolds(db)).toEqual(hold("Waiting for its issue VM to be created"));
  await sweep();
  const [, next, ...others] = await vms(db);
  expect(others).toEqual([]);
  expect(next).toMatchObject({ state: "awake", itemId: "PAS-1", runnerId: expect.any(String) });
  expect(await tick(db, drivers)).toEqual(["PAS-1"]);
  const placed = await db.run((q) => schedulerRunnerSlotsSteps(q, Date.now()));
  expect(placed.map((row) => row.runnerId)).toEqual([next!.runnerId]);
});

test("after a failed issue VM setup, an item with no usable VM provider waits with the reason", async () => {
  const { db } = await failedSetup(true);
  expect(await tick(db, {})).toEqual([]);
  expect(await listItemHolds(db)).toEqual(
    hold(
      "Waiting for an issue VM: no VM host or cloud provider is set up. An admin can add one under Workspace › Virtual machines",
    ),
  );
  expect(await vms(db)).toHaveLength(1);
});

test("an item whose owner is over their issue VM budget waits with the reason", async () => {
  const db = await world();
  await vmHost(db);
  await db.run(function* (q) {
    for (const itemId of ["PAS-8", "PAS-9"])
      yield* recordIssueVmSteps(q, {
        workspaceId: "ws",
        itemId,
        memberUserId: "owner",
        provider: "host",
        hostRunnerId: "host",
        now: Date.now(),
      });
  });
  expect(await tick(db, { host: createFakeIssueVmDriver() })).toEqual([]);
  expect(await listItemHolds(db)).toEqual(
    hold("Waiting for an issue VM: its owner already has 2 of 2"),
  );
  expect((await vms(db)).map((vm) => vm.itemId).sort()).toEqual(["PAS-8", "PAS-9"]);
});

test("with every configured VM host paused, draining or offline, the item waits instead of running elsewhere", async () => {
  const db = await world();
  await vmHost(db);
  const drivers = { host: createFakeIssueVmDriver() };
  for (const set of [
    { status: "paused" },
    { status: "draining" },
    { status: "active", lastSeenAt: 0 },
  ] as const) {
    await seed(db, (q) => q.orm.update(q.t.runner).set(set).where(eq(q.t.runner.id, "host")));
    expect(await tick(db, drivers)).toEqual([]);
    expect(await listItemHolds(db)).toEqual(hold("Waiting for a VM host to come online"));
  }
  expect(await vms(db)).toEqual([]);
});

async function cloudVm(provider: "boat") {
  const db = await world();
  await member(db);
  const options = cloud();
  const drivers = { [provider]: createIssueVmDrivers(db, undefined, options)[provider]! };
  const clock = { at: Date.now() };
  const sweep = createIssueVmSweep(db, { drivers, now: () => clock.at });
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  closers.push(async () => restore());
  await tick(db, drivers);
  await sweep();
  const [vm] = await vms(db);
  expect(vm).toMatchObject({ provider, state: "awake", runnerId: expect.any(String) });
  const name = `paws-${vm!.id.toLowerCase()}`;
  const machines = options.boat.sandboxes;
  return { db, drivers, options, sweep, clock, lines, vm: vm!, name, machines };
}

test.each(["boat"] as const)(
  "an issue VM %s no longer has is marked deleted, and its item gets a new one",
  async (provider) => {
    const { db, drivers, sweep, clock, lines, vm, name, machines } = await cloudVm(provider);
    machines.delete(name);
    await sweep();
    expect((await vms(db))[0]).toMatchObject({ state: "awake" });
    clock.at += 10 * 60_000;
    await sweep();
    const [gone] = await vms(db);
    expect(gone).toMatchObject({ id: vm.id, state: "deleted", deletedAt: clock.at });
    expect(lines).toContain(`issue VM ${vm.id} for PAS-1 is gone at ${provider}`);
    await tick(db, drivers);
    expect((await vms(db)).filter((row) => row.state === "creating")).toHaveLength(1);
  },
);

test.each(["boat"] as const)(
  "a %s error leaves the issue VM awake and is journaled",
  async (provider) => {
    const { db, options, sweep, clock, lines, vm } = await cloudVm(provider);
    const fail = async (): Promise<never> => {
      throw new ProvisioningError("getVm", "unknown", `${provider} failed with HTTP 500`, 500);
    };
    options.boat.getVm = fail;
    clock.at += 10 * 60_000;
    await sweep();
    expect((await vms(db))[0]).toMatchObject({ id: vm.id, state: "awake", deletedAt: null });
    expect(lines.some((line) => line.startsWith(`issue_vm_presence_failed vm=${vm.id}`))).toBe(
      true,
    );
  },
);

test.each(["boat", "host"])(
  "an awake %s issue VM that never enrolled a runner is failed after the create deadline",
  async (provider) => {
    const db = await world();
    await member(db);
    const clock = { at: Date.now() };
    const id = await db.transaction(function* (q) {
      const vm = yield* recordIssueVmSteps(q, {
        workspaceId: "ws",
        itemId: "PAS-1",
        memberUserId: "owner",
        provider: provider,
        now: clock.at,
      });
      yield* markIssueVmAwakeSteps(q, { id: vm, generation: 0, now: clock.at });
      return vm;
    });
    const drivers = createIssueVmDrivers(db, undefined, cloud());
    const sweep = createIssueVmSweep(db, { drivers, now: () => clock.at });
    clock.at += 15 * 60_000;
    await sweep();
    expect((await vms(db))[0]).toMatchObject({ id, state: "awake" });
    clock.at += 1;
    await sweep();
    expect((await vms(db))[0]).toMatchObject({
      id,
      state: "failed",
      failure: "The VM did not enroll a runner before its deadline",
    });
  },
);

const oversize = (db: Db) => db.run((q) => listIssueVmOversizeSteps(q, "ws"));

test.each([false, true])(
  "boat holds oversize and admits a reduced request (host enabled: %s)",
  async (host) => {
    const db = await world();
    await member(db);
    if (host) await vmHost(db);
    const boat = createFakeIssueVmDriver();
    const drivers = host ? { boat, host: createFakeIssueVmDriver() } : { boat };
    const [cpus, memory] = host ? ([20, 40] as const) : ([32, 64] as const);
    await tick(db, drivers, repository(cpus, memory, 25));
    const [blocked] = await listItemHolds(db);
    expect(blocked?.blockers[0]).toContain("largest: 16/32/251");
    expect(await vms(db)).toEqual([]);
    const rows = await oversize(db);
    expect(rows[0]).toMatchObject({ repository: "acme/web", vcpus: cpus, diskGb: 25 });
    await tick(db, drivers, repository(cpus, memory, 26));
    expect(await oversize(db)).toEqual([{ ...rows[0]!, diskGb: 26 }]);
    await tick(db, drivers, repository(16, 32));
    await createIssueVmSweep(db, { drivers })();
    expect(await vms(db)).toEqual([expect.objectContaining({ provider: "boat", state: "awake" })]);
    expect(await oversize(db)).toEqual([]);
  },
);

test("an empty host's fit separates oversize from a full host", async () => {
  const db = await world();
  await vmHost(db);
  const drivers = { host: createFakeIssueVmDriver() };
  await tick(db, drivers, repository(24, 32));
  expect(await oversize(db)).toHaveLength(1);
  expect(await vms(db)).toEqual([]);
  await db.run((q) =>
    recordIssueVmSteps(q, {
      workspaceId: "ws",
      itemId: "PAS-8",
      memberUserId: "owner",
      provider: "host",
      hostRunnerId: "host",
      spec: { vcpus: 8, memoryGb: 16, diskGb: null, packages: [] },
      now: Date.now(),
    }),
  );
  await tick(db, drivers, repository(8, 16));
  expect(await listItemHolds(db)).toEqual(hold("Waiting for room on a VM host"));
  await tick(db, drivers, repository(24, 32));
  await tick(db, { ...drivers, boat: createFakeIssueVmDriver() }, repository(8, 16));
  expect((await vms(db)).find((vm) => vm.itemId === "PAS-1")?.provider).toBe("boat");
  expect(await oversize(db)).toEqual([]);
});

test.each([402, 500])(
  "a boat create refused with HTTP %i holds the provider only for a refusal",
  async (status) => {
    const db = await world();
    const driver = createFakeIssueVmDriver();
    const drivers = { boat: driver };
    const start = Date.UTC(2026, 11, 14, 2);
    let clock = start;
    const sweep = createIssueVmSweep(db, { drivers, now: () => clock });
    const place = () =>
      db.transaction((q) =>
        issueVmPlacementSteps(q, {
          workspaceId: "ws",
          memberUserId: "owner",
          itemId: "PAS-1",
          repository: none,
          providers: ["boat"],
          now: clock,
        }),
      );
    const creates = () => driver.calls.filter(({ op }) => op === "create").length;
    const refuse = () =>
      driver.aroundNext("create", async () => {
        throw new ProvisioningError(
          "createVm",
          "unknown",
          `boat createVm failed with HTTP ${status} (unknown).`,
          status,
          "payment_required: Add a payment method",
        );
      });
    const created = {
      wait: "Waiting for its issue VM to be created",
      why: { code: "creating" as const },
    };
    const refused = async (at: number) =>
      (await readAlerts(db, at, undefined, "ws")).filter(
        ({ id }) => alertKind(id) === "issue_vm_provider_refused",
      );

    expect(await place()).toEqual(created);
    refuse();
    await sweep();
    expect(creates()).toBe(1);
    expect((await vms(db))[0]).toMatchObject({ state: "failed", deletedAt: expect.any(Number) });

    clock += 20_000;
    if (status === 500) {
      expect(await place()).toEqual(created);
      await sweep();
      expect(creates()).toBe(2);
      expect(await refused(clock)).toEqual([]);
      return;
    }
    for (const minutes of [0, 10, 29]) {
      clock = start + 20_000 + minutes * 60_000;
      expect(await place()).toEqual({
        wait: "Waiting for an issue VM: boat refused to create issue VMs. Paws tries again within 30 minutes",
        why: { code: "provider_held" },
      });
      await sweep();
    }
    expect(creates()).toBe(1);
    expect(await vms(db)).toHaveLength(1);
    expect(await refused(clock)).toEqual([
      {
        id: "issue_vm_provider_refused:boat",
        severity: "critical",
        title: "boat refused to create issue VMs with HTTP 402",
        detail:
          "boat said: payment_required: Add a payment method. Paws creates no boat VMs until Mon 14 Dec 02:30 UTC, and items wait or use another provider.",
        since: start,
      },
    ]);

    clock = start + 30 * 60_000;
    expect(await place()).toEqual(created);
    await sweep();
    expect(creates()).toBe(2);
    expect(await refused(clock)).toEqual([]);
  },
);

test("a refused create leaves no live VM, and its item says why it waits", async () => {
  const db = await world();
  const driver = createFakeIssueVmDriver();
  const clock = Date.UTC(2026, 11, 14, 2);
  const phases: string[] = [];
  const sweep = createIssueVmSweep(db, {
    drivers: { boat: driver },
    now: () => clock,
    *onPhase(q, itemId) {
      if (yield* getWorkItemSteps(q, itemId)) phases.push(itemId);
    },
  });
  const input = {
    workspaceId: "ws",
    memberUserId: "owner",
    itemId: "PAS-1",
    repository: none,
    providers: ["boat" as const],
    now: clock,
  };
  await db.transaction((q) => issueVmPlacementSteps(q, input));
  driver.aroundNext("create", async () => {
    throw new ProvisioningError("createVm", "unauthorized", "boat createVm failed", 401, "bad key");
  });
  await sweep();
  await sweep();
  expect(driver.calls.map(({ op }) => op)).toEqual(["create"]);
  expect(phases).toEqual(["PAS-1"]);
  const latest = await db.run((q) => latestItemIssueVmSteps(q, "PAS-1"));
  expect(latest).toMatchObject({ state: "failed", deletedAt: clock });
  expect(hasLiveIssueVm(latest)).toBe(false);
  expect(
    await db.transaction((q) => issueVmPlacementSteps(q, { ...input, create: false })),
  ).toEqual({
    wait: "Waiting for an issue VM: boat refused to create issue VMs. Paws tries again within 30 minutes",
    why: { code: "provider_held" },
  });
});

test("a boat network refusal fails only the VM, not the provider", async () => {
  const db = await world();
  await member(db);
  const options = cloud(
    createFakeBootstrap(),
    createFakeBoat({
      closeInbound: () => {
        throw new ProvisioningError("closeInbound", "unauthorized", "no network.write", 403);
      },
    }),
  );
  const drivers = { boat: createIssueVmDrivers(db, undefined, options).boat! };
  await tick(db, drivers);
  await createIssueVmSweep(db, { drivers })();
  expect(await vms(db)).toEqual([expect.objectContaining({ state: "failed" })]);
  expect(options.boat.calls.map(({ operation }) => operation)).toContain("closeInbound");
  expect(
    (await readAlerts(db, Date.now(), undefined, "ws")).filter(
      ({ id }) => alertKind(id) === "issue_vm_provider_refused",
    ),
  ).toEqual([]);
});

const candidate = (name: string, read: () => RepositoryVm | undefined) => ({ name, read });

const tickCandidates = (
  db: Db,
  drivers: IssueVmDrivers,
  candidates: ReturnType<typeof candidate>[],
  request?: ReturnType<typeof repository>,
) =>
  workspaceDispatchPg(db, {
    now: Date.now(),
    issueVm: (q: Q, itemId: string) =>
      issueVmPlacementSteps(q, {
        workspaceId: "ws",
        memberUserId: "owner",
        itemId,
        repository: request ?? { kind: "choosing", candidates },
        providers: Object.keys(drivers) as (keyof IssueVmDrivers)[],
        now: Date.now(),
      }),
  });

const large = candidate("acme/monorepo", () => ({
  resources: { cpus: 8, memory_gb: 16, disk_gb: 100 },
  packages: ["ripgrep"],
}));
const plain = candidate("acme/docs", () => ({ packages: ["jq"] }));

test("an intake VM is sized for the largest candidate repository", async () => {
  const db = await world();
  await vmHost(db);
  const drivers = { host: createFakeIssueVmDriver() };
  await tickCandidates(db, drivers, [plain, large]);
  expect((await vms(db)).map((vm) => vm.spec)).toEqual([
    { vcpus: 8, memoryGb: 16, diskGb: 100, packages: ["jq", "ripgrep"] },
  ]);
});

test("an intake VM waits while a candidate file is still being read", async () => {
  const db = await world();
  await vmHost(db);
  const drivers = { host: createFakeIssueVmDriver() };
  await tickCandidates(db, drivers, [large, candidate("acme/docs", () => undefined)]);
  expect(await listItemHolds(db)).toEqual(hold("Reading the repository VM requirements"));
  expect(await vms(db)).toEqual([]);
});

test("an unreadable candidate file counts as the default size", async () => {
  const db = await world();
  await vmHost(db);
  const drivers = { host: createFakeIssueVmDriver() };
  await tickCandidates(db, drivers, [large, candidate("acme/broken", () => ({ packages: [] }))]);
  expect((await vms(db))[0]?.spec).toEqual({
    vcpus: 8,
    memoryGb: 16,
    diskGb: 100,
    packages: ["ripgrep"],
  });
});

test("a merged size no provider offers creates the default VM without an oversize hold", async () => {
  const db = await world();
  await vmHost(db);
  const drivers = { host: createFakeIssueVmDriver() };
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  closers.push(async () => restore());
  const huge = candidate("acme/huge", () => ({
    resources: { cpus: 24, memory_gb: 32 },
    packages: [],
  }));
  await tickCandidates(db, drivers, [large, huge]);
  expect((await vms(db)).map((vm) => vm.spec)).toEqual([
    { vcpus: 4, memoryGb: 8, diskGb: null, packages: [] },
  ]);
  expect(await oversize(db)).toEqual([]);
  expect(lines.filter((line) => line.includes("issue_vm_candidates_too_large"))).toHaveLength(1);
});

test("a bound repository sizes the VM from that repository only", async () => {
  const db = await world();
  await vmHost(db);
  const drivers = { host: createFakeIssueVmDriver() };
  await tickCandidates(db, drivers, [large], repository(2, 4, 30));
  expect((await vms(db))[0]?.spec).toEqual({ vcpus: 2, memoryGb: 4, diskGb: 30, packages: [] });
});

test("an intake item's live VM keeps its spec", async () => {
  const db = await world();
  await vmHost(db);
  const drivers = { host: createFakeIssueVmDriver() };
  await tickCandidates(db, drivers, [plain]);
  await tickCandidates(db, drivers, [plain, large]);
  expect((await vms(db)).map((vm) => vm.spec)).toEqual([
    { vcpus: 4, memoryGb: 8, diskGb: null, packages: ["jq"] },
  ]);
});

const boatFirst = ["boat", "exe-dev", "hetzner"];
const defaultOrder = ["exe-dev", "boat", "hetzner"];
function orderRequest(
  db: Db,
  order?: unknown,
  role: "admin" | "member" = "admin",
  workspaceId = "ws",
  csrf = "csrf",
) {
  return handleIssueVmGrantRequest(
    new Request("http://127.0.0.1:8787/api/settings/issue-vm/provider-order", {
      method: order === undefined ? "GET" : "PUT",
      headers: { "content-type": "application/json", "x-paws-csrf": csrf },
      ...(order === undefined ? {} : { body: JSON.stringify(order) }),
    }),
    {
      db,
      csrfToken: "csrf",
      principal: { workspaceId, userId: "owner", role, authenticatedAt: 0, teamIds: [] },
    },
  );
}

test("only workspace admins can read and change the order and each accepted change is audited", async () => {
  const db = await world();
  expect(await (await orderRequest(db))!.json()).toEqual(defaultOrder);
  expect((await orderRequest(db, boatFirst, "member"))!.status).toBe(403);
  expect((await orderRequest(db, boatFirst, "admin", "ws", "wrong"))!.status).toBe(403);
  for (const invalid of [
    [],
    ["boat", "boat", "hetzner"],
    ["host", "boat", "exe-dev"],
    ["exe-dev", "boat", "unknown"],
  ])
    expect((await orderRequest(db, invalid))!.status).toBe(400);
  expect((await orderRequest(db, boatFirst))!.status).toBe(200);
  expect(await (await orderRequest(db))!.json()).toEqual(boatFirst);
  expect(await (await orderRequest(db, undefined, "admin", "other"))!.json()).toEqual(defaultOrder);
  expect((await orderRequest(db, undefined, "member"))!.status).toBe(403);
  const audits = await db.run((q) => q.all(q.orm.select().from(q.t.workspaceAccessAudit)));
  expect(audits).toEqual([
    expect.objectContaining({
      workspaceId: "ws",
      userId: "owner",
      action: "settings.issue_vm_provider_order",
      subject: "Set cloud issue VM order to boat, exe-dev, hetzner",
    }),
  ]);
});

test.each([
  ["default", "exe-dev"],
  ["ordered", "boat"],
  ["held", "exe-dev"],
  ["off", "exe-dev"],
  ["missing key", "exe-dev"],
  ["free host", "host"],
] as const)("new VM follows cloud placement order (%s)", async (scenario, expected) => {
  const db = await world();
  const home = tempHome();
  closers.push(async () => rmSync(home, { recursive: true, force: true }));
  writeSecretFile(vmProviderTokenPath(home, "exe-dev"), "fake-key");
  if (scenario !== "missing key") writeSecretFile(vmProviderTokenPath(home, "boat"), "fake-key");
  if (scenario !== "default") expect((await orderRequest(db, boatFirst))!.status).toBe(200);
  if (scenario === "held")
    await db.run((q) =>
      holdIssueVmProviderSteps(q, {
        workspaceId: "ws",
        provider: "boat",
        status: 402,
        since: 0,
        until: Date.now() + 60_000,
        message: "payment required",
      }),
    );
  if (scenario === "free host") await vmHost(db);
  const enabled = enabledIssueVmProviders(
    {
      boat: createFakeIssueVmDriver(),
      "exe-dev": createFakeIssueVmDriver(),
      host: createFakeIssueVmDriver(),
    },
    home,
    { offProviders: scenario === "off" ? ["boat"] : [] },
  );
  const place = () =>
    db.transaction((q) =>
      issueVmPlacementSteps(q, {
        workspaceId: "ws",
        memberUserId: "owner",
        itemId: "PAS-1",
        repository: none,
        providers: enabled,
        now: Date.now(),
      }),
    );
  await place();
  const [vm] = await vms(db);
  expect(vm?.provider).toBe(expected);
  if (scenario === "ordered") {
    await orderRequest(db, defaultOrder);
    await place();
    expect(await vms(db)).toEqual([expect.objectContaining({ id: vm!.id, provider: "boat" })]);
  }
});

type Listed = {
  providers?: string[];
  usable?: string[];
  resources?: { cpus: number; memory_gb: number };
  packages?: string[];
  error?: string;
};

async function placeListed(db: Db, file: Listed | (() => Listed | undefined), held?: string) {
  const read = () => {
    const now = typeof file === "function" ? file() : file;
    return now && { packages: [], ...now };
  };
  const usable = (typeof file === "function" ? undefined : file.usable) ?? ["exe-dev", "boat"];
  if (held)
    await db.run((q) =>
      holdIssueVmProviderSteps(q, {
        ...{ workspaceId: "ws", provider: held, status: 402, since: 0 },
        ...{ until: Date.now() + 60_000, message: "payment required" },
      }),
    );
  const placed = await db.transaction((q) =>
    issueVmPlacementSteps(q, {
      ...{ workspaceId: "ws", memberUserId: "owner", itemId: "PAS-1", now: Date.now() },
      repository: { kind: "repository", source: { name: "acme/web", read } },
      providers: [...usable, "host"],
    }),
  );
  const [vm] = await vms(db);
  return { placed, provider: vm?.provider ?? null, spec: vm?.spec };
}

test("a repository's list wins over a free host and the workspace's order", async () => {
  const db = await world();
  await vmHost(db);
  const { provider, spec } = await placeListed(db, { providers: ["boat"] });
  expect(provider).toBe("boat");
  expect(spec?.providers).toEqual(["boat"]);
  const [attempt] = await db.run((q) => itemIssueVmAttemptsSteps(q, "PAS-1"));
  expect(attempt?.listed).toBe(true);
});

test("without a list nothing changes: a free host comes first", async () => {
  const db = await world();
  await vmHost(db);
  const { provider, spec } = await placeListed(db, {});
  expect(provider).toBe("host");
  expect(spec).not.toHaveProperty("providers");
  const [attempt] = await db.run((q) => itemIssueVmAttemptsSteps(q, "PAS-1"));
  expect(attempt).not.toHaveProperty("listed");
});

test.each([
  [undefined, "boat"],
  ["boat", "host"],
])("a list is tried from left to right, %s on hold", async (held, expected) => {
  const db = await world();
  await vmHost(db);
  expect((await placeListed(db, { providers: ["boat", "host"] }, held)).provider).toBe(expected);
});

test.each([
  [{ providers: ["boat"], usable: ["exe-dev"] }, undefined, "Boat is off or has no key"],
  [{ providers: ["other-cloud"] }, undefined, "other-cloud isn't installed"],
  [{ providers: ["boat"] }, "boat", "Boat refused to create issue VMs"],
] as const)("a list with no usable provider waits: %j", async (file, held, reason) => {
  const db = await world();
  await vmHost(db);
  const { provider, placed } = await placeListed(db, file as unknown as Listed, held);
  expect(provider).toBeNull();
  expect(placed).toMatchObject({ why: { code: "listed_providers" } });
  const { wait } = placed as { wait: string };
  expect(wait).toContain(".agents/paws.yaml allows only ");
  expect(wait).toContain(reason);
});

test("Hetzner alone waits with packages in the file, and says why", async () => {
  const { provider, placed } = await placeListed(await world(), {
    ...{ providers: ["hetzner"], usable: ["hetzner"], packages: ["jq"] },
  });
  expect(provider).toBeNull();
  expect(placed).toMatchObject({
    wait: expect.stringContaining("Hetzner Cloud can't install the packages in vm.packages"),
    why: { code: "listed_providers" },
  });
});

test("a host that isn't set up is named as the reason", async () => {
  const { provider, placed } = await placeListed(await world(), { providers: ["host"] });
  expect(provider).toBeNull();
  expect(placed).toMatchObject({ wait: expect.stringContaining("No VM host is set up") });
});

test("a size that only an unlisted provider has is too large, and names the largest listed size", async () => {
  const db = await world();
  const file = { resources: { cpus: 8, memory_gb: 16, disk_gb: 400 } };
  const free = await placeListed(db, { ...file, providers: ["boat"] });
  expect(free.provider).toBeNull();
  expect(free.placed).toMatchObject({
    wait: expect.stringContaining("largest: 16/32/251"),
    why: { code: "too_large" },
  });
  expect((await placeListed(db, file)).provider).toBe("exe-dev");
});

test("a file that can't be read makes no VM, and the next good read places the item by its list", async () => {
  const db = await world();
  await vmHost(db);
  let file: Listed = { error: "`.agents/paws.yaml` could not be read" };
  const failed = await placeListed(db, () => file);
  expect(failed.provider).toBeNull();
  expect(failed.placed).toMatchObject({
    wait: "Waiting for an issue VM: `.agents/paws.yaml` could not be read",
    why: { code: "unreadable_requirements" },
  });
  file = { providers: ["boat"] };
  expect((await placeListed(db, () => file)).provider).toBe("boat");
  // Why: The VM exists, so a changed list doesn't move it.
  file = { providers: ["host"] };
  await placeListed(db, () => file);
  expect((await vms(db)).map((vm) => vm.provider)).toEqual(["boat"]);
});

const choosing = (db: Db, files: Listed[]) =>
  db.transaction((q) =>
    issueVmPlacementSteps(q, {
      ...{ workspaceId: "ws", memberUserId: "owner", itemId: "PAS-1", now: Date.now() },
      repository: {
        kind: "choosing",
        candidates: files.map((file, n) =>
          candidate(`acme/r${n}`, () => ({ packages: [], ...file })),
        ),
      },
      providers: ["exe-dev", "boat", "host"],
    }),
  );

test("work that could run in several repositories uses only what all of them allow", async () => {
  const db = await world();
  await vmHost(db);
  await choosing(db, [{ providers: ["exe-dev", "boat"] }, {}, { providers: ["boat", "host"] }]);
  expect((await vms(db)).map((vm) => vm.provider)).toEqual(["boat"]);
});

test.each([
  ["no provider in common", [{ providers: ["boat"] }, { providers: ["host"] }]],
  ["an unreadable file", [{}, { error: "`.agents/paws.yaml` could not be read" }]],
  ["a listed provider that isn't installed", [{}, { providers: ["other-cloud"] }]],
  ["more than eight repositories", Array.from({ length: 9 }, () => ({}))],
])("the repository is picked before a VM is made: %s", async (_, files) => {
  const db = await world();
  await vmHost(db);
  expect(await choosing(db, files)).toEqual({ prepare: true });
  expect(await vms(db)).toEqual([]);
});

const withTestNeed = <T extends object>(source: T, cpus: number, memoryGb: number) => ({
  ...source,
  testNeed: () => ({ cpus, memoryGb }),
});

test("test growth stops at the largest shape the VM host can actually allocate", async () => {
  const db = await world();
  // Why: Six CPUs remain after the host reserve. A six-CPU request rounds up to eight.
  await vmHost(db, 10);
  const base = repository(4, 8);
  const request = { ...base, source: withTestNeed(base.source, 4, 10) };
  await tick(db, { host: createFakeIssueVmDriver() }, request);
  expect(await oversize(db)).toEqual([]);
  expect((await vms(db))[0]).toMatchObject({
    provider: "host",
    spec: { vcpus: 4, memoryGb: 15 },
  });
});

test("an intake VM accounts for each candidate's test needs within Boat limits", async () => {
  const db = await world();
  const cpu = withTestNeed(plain, 32, 2);
  const ram = withTestNeed(repository(4, 8).source, 1, 10);
  await tickCandidates(db, { boat: createFakeIssueVmDriver() }, [cpu, ram]);
  expect(await oversize(db)).toEqual([]);
  expect((await vms(db))[0]).toMatchObject({
    provider: "boat",
    spec: { vcpus: 16, memoryGb: 15, packages: ["jq"] },
  });
});

async function installFake(db: Db, folder: string, small = false) {
  const settings = {
    schemaVersion: 1,
    scope: "workspace",
    schema: {
      type: "object",
      properties: small ? { zone: { type: "string", pattern: "^zone-[0-9]+$" } } : {},
      required: small ? ["zone"] : [],
    },
    secrets: [{ id: "token", credentialKind: "api-token", label: "Test key" }],
  };
  const code = `
    import { fakeVmProvider } from "${import.meta.resolve("./fake-vm-provider")}";
    import { boatCatalogue } from "${import.meta.resolve("../packages/plugin-boat/src/catalogue")}";
    export default () => {
      const { plugin } = fakeVmProvider();
      return {
        ...plugin,
        definition: { ...plugin.definition, vm: { label: "Test" }, settings: ${JSON.stringify(settings)} },
        catalogue: !${small} ? boatCatalogue : {
          ...boatCatalogue,
          sizes: () => boatCatalogue.sizes().slice(0,1),
          smallest: (spec) => {
            const chosen = boatCatalogue.smallest(spec);
            return chosen?.cpu === 2 ? chosen : null;
          },
        },
      };
    };`;
  const manifest = {
    format: 1,
    package: "@acme/paws-fake",
    version: "1.0.0",
    id: "fake",
    kind: "vm-provider" as const,
    label: "Fake",
    apiVersion: 1,
    needs: [],
    entry: "plugin.js",
    sha256: createHash("sha256").update(code).digest("hex"),
  };
  await db.run((q) =>
    insertPluginPackageSteps(q, {
      package: manifest.package,
      version: manifest.version,
      kind: manifest.kind,
      pluginId: manifest.id,
      manifest,
      integrity: "sha512-test",
      sha256: manifest.sha256,
      code: new TextEncoder().encode(code),
      installedBy: "owner",
      installedAt: Date.now(),
    }),
  );
  const result = await startInstalledPlugins({ store: db, folder, off: false });
  expect(result.vmProviders.map((p) => p.definition.name)).toEqual(["fake"]);
  return result.vmProviders;
}

test("a packaged VM provider runs a fake turn, sleeps, wakes and deletes only after restoration", async () => {
  const home = tempHome();
  closers.push(async () => rmSync(home, { recursive: true, force: true }));
  const original = await world();
  const providers = await installFake(original, home, true);
  const plugin = providers[0]!;
  const saved = await useSettingsStore(home, sectionSettings(original));
  closers.push(async () => saved.release());
  const create = plugin.adapter.create;
  const configurations: unknown[] = [];
  plugin.adapter.create = async (name, spec, ...rest) => {
    configurations.push(spec.options);
    return create(name, spec, ...rest);
  };
  const db = postgresDb(original.orm, TEST_AGENTS, buildIssueVmProviders(providers));
  await member(db);
  const bootstrap = createFakeBootstrap();
  const drivers = createIssueVmDrivers(db, undefined, {
    ...cloud(),
    installed: { providers, bootstrap: async () => bootstrap },
  });
  writeSecretFile(vmProviderTokenPath(home, "fake"), "fake-key");
  expect(enabledIssueVmProviders(drivers, home)).toEqual(["host", "fake"]);
  const fake = { fake: drivers.fake! };
  let now = Date.now();
  const sweep = createIssueVmSweep(db, { drivers, now: () => now });
  const small = repository(2, 4);
  const preview = await db.transaction((q) =>
    issueVmPlacementSteps(q, {
      workspaceId: "ws",
      memberUserId: "owner",
      itemId: "PAS-1",
      providers: ["fake"],
      now,
      repository: small,
      create: false,
    }),
  );
  expect(preview).toEqual({ prepare: true });
  expect(await vms(db)).toEqual([]);
  expect(await tickCandidates(db, fake, [small.source])).toEqual([]);
  const [vm] = await vms(db);
  expect(vm).toMatchObject({ provider: "fake", spec: { vcpus: 2, memoryGb: 4 } });
  await savePluginValues(original, plugin.definition, "ws", { zone: "zone-1" });
  await savePluginValues(original, plugin.definition, "other", { zone: "zone-2" });
  const name = issueVmName(vm!.id);
  bootstrap.installed.add(name);
  await sweep();
  expect((await vms(db))[0]).toMatchObject({ state: "awake", providerVmId: name });
  expect(configurations).toEqual([{ zone: "zone-1" }]);
  expect(await tick(original, { boat: drivers.boat })).toEqual([]);
  expect(await listItemHolds(original)).toEqual(hold("The plugin for this VM is missing"));
  const [itemId] = await tick(db, fake);
  expect(itemId).toBe("PAS-1");
  const [slot] = await db.run((q) => schedulerRunnerSlotsSteps(q, now));
  expect(slot?.runnerId).toBe("runner-" + name);
  await setState(db, "running");
  const turn = await runAgent({
    role: "implementer",
    profile: { agent: "codex", model: null },
    itemId: itemId!,
    runId: "turn-" + slot!.jobId,
    worktreePath: home,
    pawsRoot: join(home, ".paws"),
    prompt: "Finish the test turn",
    command: process.execPath,
    args: [
      "--no-env-file",
      new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname,
      join(home, "trace"),
    ],
    checkpoint: false,
  });
  expect(turn.stopReason).toBe("end_turn");
  await setState(db, "awaiting_input");
  await sweep();
  expect((await vms(db))[0]).toMatchObject({ state: "awake", want: "asleep" });
  await issueVmRunnersSignedOut(db, now);
  await sweep();
  expect((await vms(db))[0]?.state).toBe("asleep");
  await setState(db, "running");
  await sweep();
  expect((await vms(db))[0]?.state).toBe("awake");
  await setState(db, "completed");
  await sweep();
  now += 3_600_001;
  await createIssueVmSweep(original, { drivers: {}, now: () => now })();
  expect((await vms(db))[0]).toMatchObject({
    state: "asleep",
    deletedAt: null,
    providerVmId: name,
  });
  await sweep();
  expect((await vms(db))[0]?.state).toBe("deleted");
  expect(await providers[0]!.adapter.status(name)).toBe("missing");
});

test("an installed plugin without a network check takes no work", async () => {
  const home = tempHome();
  closers.push(async () => rmSync(home, { recursive: true, force: true }));
  const original = await world();
  const providers = await installFake(original, home);
  const plugin = providers[0]!;
  const unsafe = [
    { ...plugin, adapter: { ...plugin.adapter, verifyNetwork: undefined } },
  ] as unknown as VmProviderPlugin[];
  const db = postgresDb(original.orm, TEST_AGENTS, buildIssueVmProviders(unsafe));
  const options = cloud();
  const drivers = createIssueVmDrivers(db, undefined, {
    ...options,
    installed: { providers: unsafe, bootstrap: options.bootstrap },
  });
  writeSecretFile(vmProviderTokenPath(home, "exe-dev"), "fake-key");
  writeSecretFile(vmProviderTokenPath(home, "fake"), "fake-key");
  expect(enabledIssueVmProviders(drivers, home)).toEqual(["host", "exe-dev"]);
  expect(drivers.fake).toBeUndefined();
  const ready = postgresDb(original.orm, TEST_AGENTS, buildIssueVmProviders(providers));
  const verified = createIssueVmDrivers(ready, undefined, {
    ...options,
    installed: { providers, bootstrap: options.bootstrap },
  });
  const fake = { fake: verified.fake! };
  await tick(db, fake);
  expect(await vms(db)).toEqual([]);
  await tick(ready, fake);
  await createIssueVmSweep(db, { drivers })();
  expect(await tick(db, { boat: drivers.boat })).toEqual([]);
  expect(await vms(db)).toMatchObject([{ provider: "fake", state: "creating", deletedAt: null }]);
  expect(await listItemHolds(db)).toEqual(hold("Waiting for its issue VM provider to be enabled"));
  expect(options.exeDev.calls).toEqual([]);
});

test("a packaged provider quota refusal holds only that provider", async () => {
  const home = tempHome();
  closers.push(async () => rmSync(home, { recursive: true, force: true }));
  const original = await world();
  const providers = await installFake(original, home);
  const catalogues = [...TEST_VMS, ...buildIssueVmProviders(providers)];
  const db = postgresDb(original.orm, TEST_AGENTS, catalogues);
  await member(db);
  providers[0]!.adapter.create = async () => {
    throw Object.assign(new Error("quota"), { status: 402 });
  };
  const setup = cloud();
  const drivers = createIssueVmDrivers(db, undefined, {
    ...setup,
    installed: { providers, bootstrap: setup.bootstrap },
  });
  expect((await orderRequest(db, ["fake", ...defaultOrder]))?.status).toBe(200);
  await tick(db, { fake: drivers.fake, boat: drivers.boat });
  await createIssueVmSweep(db, { drivers })();
  expect(await readAlerts(db, Date.now(), undefined, "ws")).toContainEqual(
    expect.objectContaining({ id: "issue_vm_provider_refused:fake" }),
  );
  await tick(db, { fake: drivers.fake, boat: drivers.boat });
  expect((await vms(db)).map((vm) => vm.provider)).toEqual(["fake", "boat"]);
});

test("a provider billed until deletion keeps its cleanup driver but cannot take work", async () => {
  const original = await world();
  const { plugin } = fakeVmProvider();
  const adapter = { ...plugin.adapter };
  const providers = [
    { ...plugin, adapter, catalogue: { ...boatCatalogue, billedWhile: "exists" as const } },
  ];
  const db = postgresDb(original.orm, TEST_AGENTS, buildIssueVmProviders(providers));
  const setup = cloud();
  const drivers = createIssueVmDrivers(db, undefined, {
    ...setup,
    installed: { providers, bootstrap: setup.bootstrap },
  });
  expect(drivers.fake?.placementProblem).toContain("billing");
  expect(
    await db.run((q) =>
      canCreateIssueVmSteps(q, {
        workspaceId: "ws",
        memberUserId: "owner",
        providers: ["fake"],
        at: Date.now(),
      }),
    ),
  ).toBe(false);
  await adapter.create("paws-paid", {}, "create");
  await drivers.fake!.delete("paid", { generation: 1, signal: new AbortController().signal });
  expect(await adapter.status("paws-paid")).toBe("missing");
});

test.each([true, false])("billing upgrade retires old VMs, lost reply %s", async (lost) => {
  const home = tempHome();
  closers.push(async () => rmSync(home, { recursive: true, force: true }));
  const original = await world();
  const providers = await installFake(original, home);
  const db = postgresDb(original.orm, TEST_AGENTS, buildIssueVmProviders(providers));
  await member(db);
  const bootstrap = createFakeBootstrap();
  const drivers = () =>
    createIssueVmDrivers(db, undefined, {
      ...cloud(),
      installed: { providers, bootstrap: async () => bootstrap },
    });
  await tick(db, { fake: drivers().fake });
  const name = issueVmName((await vms(db))[0]!.id);
  bootstrap.installed.add(name);
  const plugin = providers[0]!;
  if (lost) {
    await plugin.adapter.create(name, {}, "lost-reply");
    const cleanup = { state: "deleting", operation: null, deadlineAt: null } as const;
    await db.run((q) => q.exec(q.orm.update(q.t.issueVm).set(cleanup)));
    expect((await vms(db))[0]).toMatchObject({ providerVmId: null });
  } else {
    await createIssueVmSweep(db, { drivers: drivers() })();
    expect((await vms(db))[0]?.state).toBe("awake");
  }
  expect(await plugin.adapter.status(name)).toBe("running");
  plugin.catalogue = { ...boatCatalogue, billedWhile: "exists" };
  plugin.billing = {
    installationId: "upgrade",
    listOwned: async () => null,
    deleteOwned: async () => [],
  };
  if (!lost) {
    const upgraded = postgresDb(original.orm, TEST_AGENTS, buildIssueVmProviders(providers));
    const at = Date.now() + 3_600_000;
    const spend = (store: Db) => store.run((q) => issueVmSpendSteps(q, { workspaceId: "ws", at }));
    const before = (await spend(db)).spentUsd;
    expect(before).toBeGreaterThan(0);
    expect((await spend(upgraded)).spentUsd).toBe(before);
    await db.run((q) => q.exec(q.orm.update(q.t.issueVmAwake).set({ hourlyUsd: null })));
    expect((await spend(upgraded)).spentUsd).toBeNull();
  }
  await setState(db, "completed");
  const sweep = createIssueVmSweep(db, { drivers: drivers() });
  await sweep();
  await sweep();
  expect(await plugin.adapter.status(name)).toBe("missing");
  expect((await vms(db))[0]?.state).toBe("deleted");
});

test("first boot receives only options from the workspace that claimed the VM", async () => {
  const home = tempHome();
  closers.push(async () => rmSync(home, { recursive: true, force: true }));
  const original = await world();
  const [provider] = await installFake(original, home, true);
  const settings = provider!.definition.settings;
  const configurations: unknown[] = [];
  const plugin: VmProviderPlugin = {
    ...provider!,
    definition: {
      ...provider!.definition,
      settings: { ...settings, restartRequired: true },
    },
    runnerBootstrap: {
      kind: "first-boot",
      plan: () => ({ image: "fixture", startPoweredOff: true }),
      render: () => "fixture startup data",
    },
    adapter: {
      ...provider!.adapter,
      async createFirstBoot(_name, spec, _operation, receipt) {
        await receipt.beforeAllocate();
        configurations.push({ zoneSettings: spec.options, startupData: spec.startupData });
        throw Object.assign(new Error("fixture quota refusal"), { status: 402 });
      },
    },
  };
  const providers = [plugin];
  const db = postgresDb(original.orm, TEST_AGENTS, buildIssueVmProviders(providers));
  await member(db);
  const setup = cloud();
  await savePluginValues(original, plugin.definition, "ws", { zone: "zone-3" });
  await savePluginValues(original, plugin.definition, "other", { zone: "zone-4" });
  const drivers = createIssueVmDrivers(db, undefined, {
    ...setup,
    installed: {
      providers,
      bootstrap: setup.bootstrap,
      runnerVersion: "3.4.5",
      startupSettings: await original.run(startupPluginSettingsSteps),
    },
  });
  await savePluginValues(original, plugin.definition, "ws", { zone: "zone-5" });
  await tick(db, { fake: drivers.fake }, repository(2, 4));
  await createIssueVmSweep(db, { drivers })();
  expect(configurations).toEqual([
    { zoneSettings: { zone: "zone-3" }, startupData: "fixture startup data" },
  ]);
});

const snapshotSettings: PluginSettingsDeclaration = {
  schemaVersion: 1,
  scope: "workspace",
  schema: {
    type: "object",
    properties: { snapshot: { type: "string" }, prepareSnapshot: { type: "boolean" } },
  },
  secrets: [{ id: "token", credentialKind: "api-token", label: "Key" }],
};

async function snapshotProvider() {
  const db = await world();
  await member(db);
  const { plugin, driver } = fakeVmProvider();
  let now = Date.now();
  const clock = { now: () => now, sleep: async (ms: number) => void (now += ms) };
  const versions = { runnerVersion: "1.2.3" };
  const bootstrap = createFakeBootstrap({ installKey: "abcdef123456" });
  const load = async () => ({ ...bootstrap, ...versions });
  const images = new Map<string, number>();
  const sources: string[] = [];
  const creates: { name: string; snapshot?: string; ttlSeconds?: number }[] = [];
  const refused = new Error("account plan does not allow images");
  const provider: VmProviderPlugin = {
    ...plugin,
    definition: {
      ...plugin.definition,
      settings: snapshotSettings,
    },
    catalogue: boatCatalogue,
    capabilities: { ...plugin.capabilities, snapshot: true },
    adapter: {
      ...plugin.adapter,
      async create(name, spec, key) {
        creates.push({ name, snapshot: spec.snapshot, ttlSeconds: spec.ttlSeconds });
        return plugin.adapter.create(name, spec, key);
      },
    },
    runnerBootstrap: {
      kind: "remote-exec",
      async install(context) {
        await context.assertCurrent();
        let status = await context.begin();
        while (status === "started" || status === "running") {
          await context.assertCurrent();
          status = await context.inspect();
        }
        if (status !== "succeeded") throw new Error("Installation failed");
      },
    },
    snapshots: {
      async saveSnapshot(vm, snapshot) {
        sources.push(vm);
        images.set(snapshot, now++);
      },
      snapshotState: async (snapshot) => (images.has(snapshot) ? "ready" : "missing"),
      listSnapshots: async () => [...images].map(([name, createdAt]) => ({ name, createdAt })),
      deleteSnapshot: async (snapshot) => void images.delete(snapshot),
      isPlanRefusal: (error) => error === refused,
    },
  };
  const id = await db.transaction((q) =>
    recordIssueVmSteps(q, {
      workspaceId: "ws",
      memberUserId: "owner",
      itemId: "PAS-1",
      provider: "fake",
      registry: { resolveInstalled: () => provider },
      now,
    }),
  );
  const options = {
    store: db,
    plugin: provider,
    bootstrap: load,
    readToken: () => "fake",
    enabled: () => true,
    controlPlaneUrl: () => "https://one.example",
    clock,
  };
  const job = createVmSnapshots(options)!;
  const run = () => job.run(new AbortController().signal);
  const create = async (awake = true) => {
    const drivers = createIssueVmDrivers(db, undefined, {
      ...cloud(),
      clock,
      installed: { providers: [provider], bootstrap: load },
      preparedSnapshots: (name) => (name === "fake" ? job.prepared : undefined),
    });
    await createIssueVmLifecycle(db, { drivers: { fake: drivers.fake! } }).sweep();
    if (awake) expect((await vms(db))[0]?.state).toBe("awake");
  };
  return {
    db,
    id,
    job,
    run,
    create,
    images,
    sources,
    creates,
    provider,
    driver,
    versions,
    bootstrap,
    options,
    refused,
    advance: (ms: number) => void (now += ms),
  };
}

test("an installed provider seals, restores, checks and prunes only its own images", async () => {
  const w = await snapshotProvider();
  w.images.set("paws-runner-deadbeef-other", 1);
  const snapshots: string[] = [];
  for (const version of ["1.2.3", "1.2.4", "1.2.5"]) {
    w.versions.runnerVersion = version;
    await w.run();
    snapshots.push((await w.job.prepared.find())!);
  }
  expect(snapshots[0]).toMatch(/^paws-runner-[a-f0-9]{8}-1-2-3-abcdef12$/);
  expect([...w.images.keys()]).toEqual(["paws-runner-deadbeef-other", ...snapshots.slice(1)]);
  expect(w.driver.vms.size).toBe(0);
  expect(w.sources).toHaveLength(3);
  expect(w.creates[0]).toMatchObject({ name: w.sources[0], ttlSeconds: 3600 });
  expect(w.creates[1]).toMatchObject({ snapshot: snapshots[0], ttlSeconds: 3600 });
  expect(w.bootstrap.calls.map((call) => call.step)).toEqual(
    Array(3)
      .fill(["startInstall", "installStatus", "installStatus", "sealImage", "checkImage"])
      .flat(),
  );
  await w.create();
  expect(w.creates.at(-1)).toMatchObject({ name: issueVmName(w.id), snapshot: snapshots[2] });
  const steps = w.bootstrap.calls
    .filter((call) => call.vm === issueVmName(w.id))
    .map((call) => call.step);
  expect(steps[0]).toBe("checkImage");
  expect(steps).toContain("enroll");
});

test("an installed provider honors the workspace snapshot and skips further builds", async () => {
  const w = await snapshotProvider();
  await w.run();
  await savePluginValues(w.db, w.provider.definition, "ws", { snapshot: "admin-image" });
  await w.create();
  expect(w.creates.at(-1)?.snapshot).toBe("admin-image");
  w.versions.runnerVersion = "1.2.4";
  await w.run();
  expect(w.sources).toHaveLength(1);
});

test("a plugin's own refusal classifier selects the seven-day hold", async () => {
  const w = await snapshotProvider();
  const api = w.provider.snapshots!;
  const save = api.saveSnapshot;
  api.saveSnapshot = async () => {
    throw w.refused;
  };
  await w.run();
  expect(w.driver.vms.size).toBe(0);
  api.saveSnapshot = save;
  w.advance(7 * 24 * 3600_000 - 1);
  await w.run();
  expect(w.creates).toHaveLength(1);
  w.advance(1);
  await w.run();
  expect(await w.job.prepared.find()).not.toBeNull();
});

test("a plugin without the capability is never asked for snapshot operations", async () => {
  const w = await snapshotProvider();
  const plugin = {
    ...w.provider,
    capabilities: { ...w.provider.capabilities, snapshot: false },
    get snapshots(): never {
      throw new Error("unexpected snapshot access");
    },
  };
  expect(
    createVmSnapshots({
      ...w.options,
      plugin: { ...w.provider, catalogue: { ...w.provider.catalogue, billedWhile: "exists" } },
    }),
  ).toBeNull();
  expect(createVmSnapshots({ ...w.options, plugin })).toBeNull();
  expect(w.driver.calls).toEqual([]);
});

test("a missing prepared image on a package provider retries from the base VM", async () => {
  const w = await snapshotProvider();
  await w.run();
  const missing = await w.job.prepared.find();
  expect(missing).not.toBeNull();
  w.images.clear();
  const create = w.provider.adapter.create;
  w.provider.adapter.create = async (name, spec, key, report) => {
    if (spec.snapshot === missing) throw Object.assign(new Error("missing"), { status: 404 });
    return create(name, spec, key, report);
  };
  await w.create();
  expect(await w.job.prepared.find()).toBeNull();
  expect(w.creates.at(-1)?.snapshot).toBeUndefined();
});

test("the builder keeps the startup snapshot preference until restart", async () => {
  const w = await snapshotProvider();
  const settings = { ...w.provider.definition.settings!, restartRequired: true };
  const definition = { ...w.provider.definition, settings };
  await savePluginValues(w.db, definition, "ws", { prepareSnapshot: false });
  const startupSettings = await w.db.run(startupPluginSettingsSteps);
  await savePluginValues(w.db, definition, "ws", { prepareSnapshot: true });
  const job = () =>
    createVmSnapshots({ ...w.options, plugin: { ...w.provider, definition }, startupSettings })!;
  await job().run(new AbortController().signal);
  expect(w.creates).toEqual([]);
});

test.each(["source", "trial"])(
  "a new worker finishes cleanup after a stop during %s deletion",
  async (phase) => {
    const w = await snapshotProvider();
    const stop = new AbortController();
    const adapter = w.provider.adapter;
    const remove = adapter.delete;
    adapter.delete = async (name) => {
      if (name.endsWith("-check") === (phase === "trial")) {
        stop.abort();
        throw new Error("worker stopped during cleanup");
      }
      return remove(name);
    };
    await w.job.run(stop.signal);
    const [snapshot] = w.images.keys();
    const [pending] = w.driver.vms.keys();
    // Why: A process that dies during cleanup never commits the graceful shutdown hold.
    await w.db.run((q) => clearSyncCursorSteps(q, `fake-snapshot-hold:${snapshot}`));
    const worker = createVmSnapshots(w.options)!;
    const recovered: (string | null)[] = [];
    adapter.delete = async (name) => {
      if (name === pending) recovered.push(worker.vmId(name));
      return remove(name);
    };
    await worker.run(new AbortController().signal);
    expect(recovered).toEqual([pending!]);
    expect(w.driver.vms.size).toBe(0);
    expect(await worker.prepared.find()).toBe(snapshot!);
    expect(w.creates).toHaveLength(2);
    expect(w.bootstrap.calls.filter((call) => call.step === "checkImage")).toHaveLength(1);
  },
);

test.each(["deadline", "live image", "live VM"])(
  "no duplicate allocation after a missing reply with %s",
  async (reason) => {
    const w = await snapshotProvider();
    await w.run();
    let requests = 0;
    w.provider.adapter.create = async () => {
      requests++;
      throw new ProvisioningError("getVm", "missing", "fixture");
    };
    w.provider.snapshots!.snapshotState = async () => {
      if (reason === "deadline") w.advance(24 * 3600_000);
      return reason === "live image" ? "ready" : "missing";
    };
    if (reason === "live VM") w.provider.adapter.status = async () => "running";
    await w.create(false);
    expect(requests).toBe(1);
    expect(!!(await w.job.prepared.find())).toBe(reason !== "deadline");
  },
);

async function lifetimeVm(listsSizes = true) {
  const home = tempHome();
  closers.push(async () => rmSync(home, { recursive: true, force: true }));
  const original = await world();
  const [base] = await installFake(original, home);
  const bootstrap = createFakeBootstrap();
  const size = { cpu: 4, memoryGb: 8, diskGb: 60, hourlyUsd: 0.03, stoppedHourlyUsd: 0.03 };
  const seen: { created: string[]; deleted: string[][] } = { created: [], deleted: [] };
  const billing: NonNullable<VmProviderPlugin["billing"]> = {
    installationId: "cloud-account",
    async listOwned(name) {
      return [name, "ip"];
    },
    async deleteOwned(name, ids) {
      seen.deleted.push([...ids]);
      await base!.adapter.delete(name);
      return ids;
    },
  };
  const plugin: VmProviderPlugin = {
    ...base!,
    billing,
    catalogue: {
      ...boatCatalogue,
      billedWhile: "exists",
      price: () => size,
      smallest: () => size,
      sizes: () => (listsSizes ? [size] : []),
    },
    adapter: {
      ...base!.adapter,
      async create(name, spec, ...args) {
        seen.created.push(name);
        return base!.adapter.create(name, spec, ...args);
      },
    },
  };
  const providers = [plugin];
  const db = postgresDb(original.orm, TEST_AGENTS, buildIssueVmProviders(providers));
  await member(db);
  let now = Date.now();
  const setup = cloud(bootstrap);
  const create = () =>
    createIssueVmDrivers(db, undefined, {
      ...setup,
      now: () => now,
      installed: { providers, bootstrap: setup.bootstrap, runnerVersion: "3.4.5" },
    });
  const rows = () => db.run((q) => q.all(q.orm.select().from(q.t.hetznerAllocation)));
  const sweep = () => createIssueVmSweep(db, { drivers: create(), now: () => now })();
  const queue = async () => {
    await tick(db, { fake: create().fake });
    const [vm] = await vms(db);
    const name = issueVmName(vm!.id);
    bootstrap.installed.add(name);
    return name;
  };
  return {
    db,
    billing,
    plugin,
    seen,
    rows,
    queue,
    sweep,
    create,
    advance: (ms = 61_000) => (now += ms),
  };
}

test("a plugin billed for VM lifetime reserves before create and only closes on exact deletion", async () => {
  const { db, plugin, billing, seen, rows, queue, sweep, advance } = await lifetimeVm();
  const name = await queue();
  const create = plugin.adapter.create;
  let reserved = false;
  plugin.adapter.create = async (...args) => {
    reserved = (await rows())[0]?.hourlyUsdMicros === 30_000;
    return create(...args);
  };
  await sweep();
  expect(reserved).toBe(true);
  expect(seen.created).toEqual([name]);
  expect((await vms(db))[0]?.state).toBe("awake");
  expect(await rows()).toMatchObject([
    { serverId: name, primaryIpv4Id: "ip", primaryIpv6Id: "", endedAt: null },
  ]);
  const remove = billing.deleteOwned;
  billing.deleteOwned = async () => [name, "wrong"];
  await setState(db, "completed");
  await sweep();
  await sweep();
  expect((await vms(db))[0]?.state).toBe("deleting");
  expect((await rows())[0]?.endedAt).toBeNull();
  billing.deleteOwned = remove;
  advance();
  await sweep();
  expect(seen.deleted).toEqual([[name, "ip"]]);
  expect((await rows())[0]?.cleanup).toBe("deleted");
  expect((await vms(db))[0]?.state).toBe("deleted");
});

test("a lost create keeps the slot until inventory proves all charges were removed", async () => {
  const { db, plugin, billing, seen, rows, queue, sweep, advance } = await lifetimeVm();
  const name = await queue();
  const create = plugin.adapter.create;
  plugin.adapter.create = async (...args) => {
    await create(...args);
    throw new Error("lost answer");
  };
  billing.listOwned = async () => null;
  await sweep();
  await sweep();
  expect(seen.created).toEqual([name]);
  expect(seen.deleted).toEqual([]);
  expect(await rows()).toMatchObject([{ serverId: null, endedAt: null }]);
  expect(
    await db.run((q) =>
      canCreateIssueVmSteps(q, {
        workspaceId: "ws",
        memberUserId: "owner",
        providers: ["fake"],
        at: Date.now(),
      }),
    ),
  ).toBe(false);
  for (const bad of [[], [name, "ip", "ip"], [name, "ip", "other", "excess"]]) {
    billing.listOwned = async () => bad;
    advance();
    await sweep();
    expect((await rows())[0]?.endedAt).toBeNull();
    expect(seen.deleted).toEqual([]);
  }
  billing.listOwned = async () => [name, "ip", "volume"];
  // Why: The three failed deletes reached the limit, so the next retry waits the longer interval.
  advance(ISSUE_VM_DELETE_SLOW_RETRY_MS);
  await sweep();
  expect(seen.deleted).toEqual([[name, "ip", "volume"]]);
  expect((await rows())[0]?.cleanup).toBe("deleted");
});

test("an unaffordable installation never makes a provider request", async () => {
  const { db, seen, rows, queue, sweep } = await lifetimeVm();
  await queue();
  await db.run((q) =>
    saveIssueVmSpendSettingsSteps(q, {
      workspaceId: "ws",
      defaultLimitUsd: 0.01,
      changes: { monthlyLimitUsd: 0.01 },
      now: Date.now(),
      updatedBy: "owner",
    }),
  );
  await sweep();
  expect(seen.created).toEqual([]);
  expect(await rows()).toEqual([]);
});

test.each([
  ["that lists its sizes", true],
  ["that lists no sizes", false],
])(
  "a first-boot plugin %s receives the reservation before its callback, even when it never allocates",
  async (_name, listsSizes) => {
    const { plugin, billing, seen, rows, queue, sweep } = await lifetimeVm(listsSizes);
    let held = false;
    plugin.runnerBootstrap = {
      kind: "first-boot",
      plan: () => ({ image: "fixture", startPoweredOff: true }),
      render: () => "fixture startup data",
    };
    plugin.adapter.createFirstBoot = async () => {
      held = (await rows())[0]?.endedAt === null;
      throw Object.assign(new Error("refused"), { status: 402 });
    };
    billing.listOwned = async () => "not_allocated";
    const { catalogue } = plugin;
    plugin.catalogue = { ...catalogue, sizes: () => [], smallest: () => null };
    expect(issueVmDriverProblem(plugin)).toBe("The plugin offers no VM sizes.");
    plugin.catalogue = catalogue;
    expect(issueVmDriverProblem(plugin)).toBeNull();
    await queue();
    await sweep();
    expect(held).toBe(true);
    expect((await rows())[0]?.endedAt).toBeNull();
    await sweep();
    expect(seen.deleted).toEqual([]);
    expect((await rows())[0]?.cleanup).toBe("not_allocated");
  },
);

test("an open allocation stays with its installation when a provider changes accounts", async () => {
  const { db, plugin, seen, rows, queue, sweep, advance } = await lifetimeVm();
  const name = await queue();
  await sweep();
  const original = plugin.billing!;
  plugin.billing = { ...original, installationId: "other-account" };
  await setState(db, "completed");
  await sweep();
  await sweep();
  expect(seen.deleted).toEqual([]);
  expect((await rows())[0]?.endedAt).toBeNull();
  plugin.billing = original;
  advance();
  await sweep();
  expect(seen.deleted).toEqual([[name, "ip"]]);
  expect((await rows())[0]?.cleanup).toBe("deleted");
});

test("one billed server is enough and an uncertain deletion does not expose the provider error", async () => {
  const { db, billing, rows, queue, sweep, advance } = await lifetimeVm();
  const name = await queue();
  billing.listOwned = async () => [name];
  await sweep();
  expect(await rows()).toMatchObject([{ serverId: name, primaryIpv4Id: "", primaryIpv6Id: "" }]);
  const remove = billing.deleteOwned;
  billing.deleteOwned = async () => {
    throw new Error("untrusted provider detail");
  };
  await setState(db, "completed");
  await sweep();
  await sweep();
  expect((await vms(db))[0]?.failure).toBe(
    "The VM provider could not verify its billed resources.",
  );
  expect((await rows())[0]?.endedAt).toBeNull();
  billing.deleteOwned = remove;
  advance();
  await sweep();
  expect((await rows())[0]?.cleanup).toBe("deleted");
});

test("a stale process cannot reserve with an uninstalled package", async () => {
  const { db, seen, rows, queue, sweep } = await lifetimeVm();
  await queue();
  await db.run((q) => q.exec(q.orm.delete(q.t.pluginPackage)));
  await sweep();
  expect(seen.created).toEqual([]);
  expect(await rows()).toEqual([]);
});

test("a lifetime provider cannot create from a withdrawn workspace image", async () => {
  const { db, plugin, seen, rows, queue, sweep } = await lifetimeVm();
  plugin.capabilities = { ...plugin.capabilities, snapshot: true };
  plugin.definition = { ...plugin.definition, settings: snapshotSettings };
  await queue();
  await savePluginValues(db, plugin.definition, "ws", { snapshot: "previous" });
  const run = db.run;
  let changed = false;
  db.run = async (query) => {
    const result = await run(query);
    if (
      result &&
      typeof result === "object" &&
      "snapshot" in result &&
      result.snapshot === "previous"
    ) {
      changed = true;
      db.run = run;
      await savePluginValues(db, plugin.definition, "ws", { snapshot: "" });
    }
    return result;
  };
  await sweep();
  expect(changed).toBe(true);
  expect(seen.created).toEqual([]);
  expect(await rows()).toEqual([]);
});
