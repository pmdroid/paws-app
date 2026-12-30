import { afterEach, beforeEach, expect, test } from "bun:test";
import { clearSyncCursorSteps, type Db } from "../src/db";
import {
  createPreparedIssueVms,
  createVmSnapshots,
  createStartQueue,
  recordIssueVmSteps,
  runVmSnapshots,
} from "../src/issue-vm";
import { setJournalSink } from "../src/journal";
import {
  createFakeBoat,
  createFakeBootstrap,
  BootstrapError,
  ProvisioningError,
  type FakeBoatOptions,
} from "../src/provisioning";
import { startupPluginSettingsSteps } from "../src/plugin-settings";
import { fakeBoatPlugin } from "./fake-boat-plugin";
import { savePluginValues } from "./plugin-values";
import { tempStore } from "./pglite";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

const HOUR = 3_600_000;
const SIZE = { cpu: 4, memoryGb: 8 };

let db: Db;
let workspaceId: string;
let close: () => Promise<void>;
let lines: string[];
let restoreJournal: () => void;
beforeEach(async () => {
  lines = [];
  restoreJournal = setJournalSink((line) => lines.push(line));
  const opened = await tempStore();
  db = opened.db;
  close = opened.close;
  const { queue, workspace, userId } = await workspaceWithRunners(db);
  workspaceId = workspace.id;
  await queue("item");
  await db.transaction((q) =>
    recordIssueVmSteps(q, {
      itemId: "item",
      workspaceId,
      memberUserId: userId,
      now: NOW,
      provider: "boat",
      spec: { vcpus: 2, memoryGb: 4, diskGb: null, packages: [] },
    }),
  );
});
afterEach(async () => {
  restoreJournal();
  await close();
});

function setup(boatOptions: FakeBoatOptions = {}) {
  let now = NOW + 1;
  const clock = {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
  };
  const state = {
    enabled: true,
    installKey: "a".repeat(64),
    version: "1.2.3",
    agents: null as string | null,
  };
  const boat = createFakeBoat({ now: clock.now, ...boatOptions });
  const plugin = fakeBoatPlugin(boat);
  const { adapter } = plugin;
  const bootstrap = createFakeBootstrap();
  const current = async () => ({
    ...bootstrap,
    runnerVersion: state.version,
    installKey: state.installKey,
  });
  const open = (
    controlPlaneUrl: string | null = "https://paws.example.com",
    checkNetwork?: () => Promise<void>,
  ) =>
    createVmSnapshots({
      store: db,
      plugin,
      bootstrap: current,
      agents: () => state.agents,
      readToken: () => "boat_fake-key",
      enabled: () => state.enabled,
      controlPlaneUrl: () => controlPlaneUrl,
      ...(checkNetwork ? { checkNetwork } : {}),
      clock,
    })!;
  const snapshots = open();
  const ids = new Map<string, string>();
  const vms = createPreparedIssueVms({
    provider: "boat",
    adapter,
    bootstrap,
    prepared: snapshots.prepared,
    queue: createStartQueue({ startsPerMinute: 10, clock }),
    readToken: () => "boat_fake-key",
    rememberedId: async (name) => ids.get(name) ?? null,
    remember: (name, id) => void ids.set(name, id),
    clock,
  });
  const create = (name: string, snapshot: string | null = null) =>
    vms.create({
      name,
      key: `key-${name}`,
      snapshot,
      size: SIZE,
      mintToken: async () => "token",
    });
  const steps = (vm: string) =>
    bootstrap.calls.filter((call) => call.vm === vm).map((call) => call.step);
  const stops = (vm: string) =>
    boat.calls.filter((call) => call.operation === "stopVm" && call.vm === vm).length;
  const run = (signal = new AbortController().signal) => snapshots.run(signal);
  const creates = () => boat.calls.filter((call) => call.operation === "createVm");
  return {
    boat,
    plugin,
    current,
    clock,
    adapter,
    bootstrap,
    snapshots,
    open,
    state,
    create,
    steps,
    stops,
    run,
    creates,
    advance: (ms: number) => (now += ms),
  };
}

test("Paws builds, checks and saves a snapshot, and new VMs start from it without a stop", async () => {
  const w = setup();
  await w.run();
  const snapshot = (await w.snapshots.prepared.find())!;
  expect(snapshot).toMatch(/^paws-runner-[0-9a-f]{8}-1-2-3-aaaaaaaa$/);
  const [source, trial] = w.creates().map((call) => call.vm);
  expect(w.steps(source!)).toEqual(["startInstall", "installStatus", "installStatus", "sealImage"]);
  expect(w.stops(source!)).toBe(1);
  expect(w.steps(trial!)).toEqual(["checkImage"]);
  expect(w.boat.sandboxes.size).toBe(0);

  await w.create("pas-1-vm");
  expect(w.boat.sandboxes.get("pas-1-vm")).toMatchObject({
    from: snapshot,
    size: SIZE,
    ttlSeconds: null,
  });
  expect(w.stops("pas-1-vm")).toBe(0);
  expect(w.steps("pas-1-vm")[0]).toBe("checkImage");
  expect(w.steps("pas-1-vm")).toContain("enroll");

  await w.run();
  expect(w.creates()).toHaveLength(3);
});

test("a snapshot holds the installed agents, and an older list is used until the new one is ready", async () => {
  const w = setup();
  await w.run();
  const bare = (await w.snapshots.prepared.find())!;
  const lists = ["agents 1", "agents 2"];
  let before = bare;
  for (const list of lists) {
    w.state.agents = list;
    expect(await w.snapshots.prepared.find()).toBe(before);
    await w.run();
    const next = (await w.snapshots.prepared.find())!;
    expect(next).toMatch(new RegExp(`^${bare}-[0-9a-f]{8}$`));
    expect(next).not.toBe(before);
    const source = w.creates().at(-2)!.vm;
    expect(w.steps(source).slice(-2)).toEqual(["installAgents", "sealImage"]);
    before = next;
  }
  expect(w.bootstrap.agentRequests).toEqual(lists);
  w.advance(1);
  w.state.agents = lists[0]!;
  const again = await w.snapshots.prepared.find();
  expect(again).not.toBe(bare);
  expect(again).not.toBe(before);

  w.state.version = "1.2.4";
  expect(await w.snapshots.prepared.find()).toBeNull();
});

test("agents that can't be installed save no snapshot, and new VMs keep the older one", async () => {
  const w = setup();
  await w.run();
  const bare = await w.snapshots.prepared.find();
  w.state.agents = "agents";
  w.bootstrap.fail("installAgents", "npm did not answer");
  await w.run();
  expect(w.boat.sandboxes.size).toBe(0);
  expect([...w.boat.snapshots.keys()]).toEqual([bare!]);
  const built = w.creates().length;
  w.advance(6 * HOUR - 1);
  await w.run();
  expect(w.creates()).toHaveLength(built);
  await w.create("pas-1-vm");
  expect(w.boat.sandboxes.get("pas-1-vm")?.from).toBe(bare);
  w.advance(1);
  await w.run();
  expect(await w.snapshots.prepared.find()).not.toBe(bare);
});

test("with a new runner version, an agent that can't be installed leaves a snapshot without agents", async () => {
  const w = setup();
  w.state.agents = "agents";
  w.bootstrap.fail("installAgents", "npm has no such package", 2);
  await w.run();
  expect(await w.snapshots.prepared.find()).toBeNull();
  await w.run();
  expect(await w.snapshots.prepared.find()).toMatch(/-aaaaaaaa$/);
  const built = w.creates().length;
  await w.run();
  expect(w.creates()).toHaveLength(built);
  w.advance(6 * HOUR);
  await w.run();
  await w.run();
  expect(await w.snapshots.prepared.find()).toMatch(/-aaaaaaaa$/);
  w.advance(6 * HOUR);
  await w.run();
  expect(await w.snapshots.prepared.find()).toMatch(/-aaaaaaaa-[0-9a-f]{8}$/);
});

test("the build never enrolls a runner and its VMs stop themselves", async () => {
  const seen: (number | null)[] = [];
  const w = setup({ closeInbound: (vm) => void seen.push(w.boat.sandboxes.get(vm)!.ttlSeconds) });
  await w.run();
  // Why: The source VM is checked before setup, after its sleep test and after sealing; the trial VM once.
  expect(seen).toEqual([3_600, 3_600, 3_600, 3_600]);
  const steps = w.bootstrap.calls.map((call) => call.step);
  for (const step of ["stageToken", "joinNetwork", "enroll", "startRunner"] as const)
    expect(steps).not.toContain(step);
});

test("without a prepared snapshot a VM installs as before", async () => {
  const w = setup();
  await w.create("pas-1-vm");
  expect(w.boat.sandboxes.get("pas-1-vm")?.from).toBeNull();
  expect(w.stops("pas-1-vm")).toBe(1);
  expect(w.steps("pas-1-vm")[0]).toBe("startInstall");
});

test("without an address yet, nothing is built and a VM installs as before", async () => {
  const w = setup();
  const waiting = w.open(null);
  await waiting.run(new AbortController().signal);
  expect(w.creates()).toHaveLength(0);
  expect(await waiting.prepared.find()).toBeNull();
});

test("while VMs can't reach Paws nothing is built, and the first run after that builds", async () => {
  const w = setup();
  let reachable = false;
  const waiting = w.open(undefined, async () => {
    if (!reachable) throw new Error("Tailscale isn't running.");
  });
  await waiting.run(new AbortController().signal);
  expect(w.creates()).toHaveLength(0);
  reachable = true;
  await waiting.run(new AbortController().signal);
  expect(w.creates()).not.toHaveLength(0);
  expect(await waiting.prepared.find()).not.toBeNull();
});

test("a workspace's own snapshot wins, and Paws builds none when every workspace has one", async () => {
  const w = setup();
  await w.run();
  await w.create("pas-1-vm", "mine");
  expect(w.boat.sandboxes.get("pas-1-vm")?.from).toBe("mine");
  expect(w.stops("pas-1-vm")).toBe(1);

  await savePluginValues(db, w.plugin.definition, workspaceId, { snapshot: "mine" });
  w.state.version = "1.2.4";
  const before = w.creates().length;
  await w.run();
  expect(w.creates()).toHaveLength(before);
});

test("nothing is built while it is off or Boat has not been used for two weeks", async () => {
  const w = setup();
  w.state.enabled = false;
  await w.run();
  expect(await w.snapshots.prepared.find()).toBeNull();
  w.state.enabled = true;
  w.advance(15 * 24 * HOUR);
  await w.run();
  expect(w.boat.calls).toEqual([]);
});

test("a refused plan deletes the build VM and waits a week", async () => {
  let refuse = true;
  const w = setup({
    saveSnapshot: () => {
      if (refuse)
        throw new ProvisioningError(
          "saveSnapshot",
          "unauthorized",
          "No.",
          403,
          "plan_required: $100",
        );
    },
  });
  await w.run();
  expect(w.boat.sandboxes.size).toBe(0);
  expect(await w.snapshots.prepared.find()).toBeNull();
  expect(lines.join()).toContain(" reason=No. detail=plan_required: $100");
  refuse = false;
  w.advance(6 * 24 * HOUR);
  await w.run();
  expect(w.creates()).toHaveLength(1);
  w.advance(25 * HOUR);
  await w.run();
  expect(await w.snapshots.prepared.find()).not.toBeNull();
});

test("a snapshot whose check fails is never used", async () => {
  const w = setup();
  w.bootstrap.fail("checkImage", "Docker for agent jobs is not working");
  await w.run();
  expect(w.boat.sandboxes.size).toBe(0);
  expect(await w.snapshots.prepared.find()).toBeNull();
  expect(w.boat.snapshots.size).toBe(0);
  await w.create("pas-1-vm");
  expect(w.boat.sandboxes.get("pas-1-vm")?.from).toBeNull();
});

test("a failed build logs the end of a command's output and what the provider said", async () => {
  let refuse = true;
  const w = setup({
    saveSnapshot: () => {
      if (!refuse) return;
      const cause = new ProvisioningError("execVm", "unknown", "HTTP 500.", 500, "gone: Bearer no");
      throw new BootstrapError("install", "vm: HTTP 500.", { cause });
    },
  });
  await w.run();
  expect(lines.join()).toContain(" detail=gone: Bearer [redacted]");
  refuse = false;
  w.bootstrap.fail("checkImage", `install failed: ${"x".repeat(300)} E: no such package`);
  w.advance(7 * HOUR);
  await w.run();
  expect(lines.join()).toContain("E: no such package");
});

test("a failed build logs its reason on one short line without secrets", async () => {
  const w = setup();
  w.bootstrap.fail(
    "checkImage",
    `Docker is not working\nAuthorization: Bearer made-up-value ${"x".repeat(700)}`,
  );
  await w.run();
  const failed = lines.filter((line) => line.startsWith("boat_snapshot_failed "));
  expect(failed).toHaveLength(1);
  const [, reason] = failed[0]!.split(" retry_in_ms=21600000 reason=");
  expect(reason).toContain("-check: Docker is not working Authorization: Bearer [redacted] xxx");
  expect(reason).toHaveLength(600);
  expect(lines.join()).not.toContain("made-up-value");
});

test("a provider that fails outside its build is logged by name and the others still run", async () => {
  const w = setup();
  const jobs = new Map<string, Pick<typeof w.snapshots, "run">>([
    ["broken", { run: () => Promise.reject(new Error("no installer for Bearer made-up-value")) }],
    ["boat", w.snapshots],
  ]);
  await expect(runVmSnapshots(jobs, new AbortController().signal)).rejects.toThrow(
    "Failed to prepare one or more VM snapshots.",
  );
  expect(lines).toContain(
    "catch item=none operation=vm-snapshots.broken error=no installer for Bearer [redacted]",
  );
  expect(await w.snapshots.prepared.find()).not.toBeNull();
});

test("a finished snapshot from a build Paws was stopped in is only checked", async () => {
  const before = setup();
  await before.run();
  const snapshot = (await before.snapshots.prepared.find())!;
  await db.run((q) => clearSyncCursorSteps(q, `boat-snapshot-ready:${snapshot}`));
  const w = setup();
  w.boat.snapshots.set(snapshot, { state: "ready", createdAt: NOW });
  await w.run();
  expect(await w.snapshots.prepared.find()).toBe(snapshot);
  expect(w.creates().map((call) => call.vm.endsWith("-check"))).toEqual([true]);
});

test("a prepared snapshot that stops working is dropped after one failed VM", async () => {
  const w = setup();
  await w.run();
  w.bootstrap.fail("checkImage", "Docker for agent jobs is not working");
  await expect(w.create("pas-1-vm")).rejects.toThrow("Docker for agent jobs");
  await w.create("pas-2-vm");
  expect(w.boat.sandboxes.get("pas-2-vm")?.from).toBeNull();
});

test("a snapshot deleted at Boat falls back to the default image in the same create", async () => {
  const w = setup();
  await w.run();
  w.boat.snapshots.clear();
  await w.create("pas-1-vm");
  expect(w.boat.sandboxes.get("pas-1-vm")?.from).toBeNull();
  expect(w.steps("pas-1-vm")[0]).toBe("startInstall");
  expect(await w.snapshots.prepared.find()).toBeNull();
});

test("a create interrupted before the snapshot existed reuses its VM", async () => {
  const w = setup();
  const first = await w.boat.createVm("pas-1-vm", SIZE, { key: "key-pas-1-vm" });
  await w.run();
  const vm = await w.create("pas-1-vm");
  expect(vm.id).toBe(first.id);
  expect(w.stops("pas-1-vm")).toBe(1);
  expect(await w.snapshots.prepared.find()).not.toBeNull();
});

test("a new version gets its own snapshot; the newest two stay and another Paws's are untouched", async () => {
  const w = setup();
  await w.open("https://other.example.com").run(new AbortController().signal);
  const [other] = [...w.boat.snapshots.keys()];
  const made: string[] = [];
  for (const version of ["1.2.3", "1.2.4", "1.2.5"]) {
    w.state.version = version;
    expect(await w.snapshots.prepared.find()).toBeNull();
    await w.run();
    made.push((await w.snapshots.prepared.find())!);
  }
  expect([...w.boat.snapshots.keys()].sort()).toEqual([other!, made[1]!, made[2]!].sort());
});

test("stopping Paws deletes the build VM and the next start builds again at once", async () => {
  const stop = new AbortController();
  const w = setup({ saveSnapshot: () => stop.abort() });
  await w.run(stop.signal);
  expect(w.boat.sandboxes.size).toBe(0);
  expect(lines.join()).toMatch(/boat_snapshot_failed snapshot=\S+ retry_in_ms=0 reason=\S+/);
  w.advance(1);
  await w.run();
  expect(await w.snapshots.prepared.find()).not.toBeNull();
});

test.each(["source", "trial"])(
  "a stop while Boat allocates the %s still removes the returned VM",
  async (phase) => {
    const stop = new AbortController();
    const w = setup();
    const create = w.adapter.create;
    w.adapter.create = async (name, size, request) => {
      const vm = await create(name, size, request);
      if (name.endsWith("-check") === (phase === "trial")) stop.abort();
      return vm;
    };
    await w.run(stop.signal);
    expect(stop.signal.aborted).toBe(true);
    expect(w.boat.sandboxes.size).toBe(0);
    expect(await w.snapshots.prepared.find()).toBeNull();
  },
);

test("a failed seal blocks saving and holds the build for six hours", async () => {
  const w = setup();
  w.bootstrap.fail("sealImage", "could not clear image");
  await w.run();
  expect(w.boat.calls.some((call) => call.operation === "saveSnapshot")).toBe(false);
  expect(w.boat.sandboxes.size).toBe(0);
  w.advance(6 * HOUR - 1);
  await w.run();
  expect(w.creates()).toHaveLength(1);
  w.advance(1);
  await w.run();
  expect(await w.snapshots.prepared.find()).not.toBeNull();
});

test("turning off preparation during a restart still removes the recorded build VM", async () => {
  const w = setup();
  const remove = w.adapter.delete;
  w.adapter.delete = async () => {
    throw new Error("interrupted");
  };
  await w.run();
  const before = w.creates().length;
  expect(before).toBeGreaterThan(0);
  expect(w.boat.sandboxes.size).toBeGreaterThan(0);
  w.state.enabled = false;
  w.adapter.delete = remove;
  await w.open().run(new AbortController().signal);
  expect(w.boat.sandboxes.size).toBe(0);
  expect(w.creates()).toHaveLength(before);
});

test("a provider builds and checks with the selected options and never crosses zones", async () => {
  const w = setup();
  const settings = {
    schemaVersion: 1,
    scope: "installation",
    restartRequired: true,
    schema: { type: "object", properties: { zone: { type: "string" } }, required: ["zone"] },
    secrets: [{ id: "token", credentialKind: "api-token", label: "Key" }],
  } as const;
  const plugin = { ...w.plugin, definition: { ...w.plugin.definition, settings } };
  const seen: unknown[] = [];
  const create = plugin.adapter.create;
  plugin.adapter.create = async (name, spec, key, reporter) => {
    seen.push(spec.options);
    return create(name, spec, key, reporter);
  };
  const job = async (options: Record<string, string>) => {
    await savePluginValues(db, plugin.definition, null, options);
    const startupSettings = await db.run(startupPluginSettingsSteps);
    return createVmSnapshots({
      store: db,
      plugin,
      bootstrap: w.current,
      clock: w.clock,
      startupSettings,
      enabled: () => true,
      readToken: () => "fake",
      controlPlaneUrl: () => "https://one.example",
    })!;
  };
  const signal = new AbortController().signal;
  await (await job({})).run(signal);
  expect(seen).toEqual([]);
  const first = await job({ zone: "east" });
  await first.run(signal);
  expect(seen).toEqual([{ zone: "east" }, { zone: "east" }]);
  const east = await first.prepared.find({ zone: "east" });
  expect(east).not.toBeNull();
  expect(await first.prepared.find({ zone: "west" })).toBeNull();
  const second = await job({ zone: "west" });
  await second.run(signal);
  const west = await second.prepared.find({ zone: "west" });
  expect(west).not.toBeNull();
  expect(west).not.toBe(east);
});
