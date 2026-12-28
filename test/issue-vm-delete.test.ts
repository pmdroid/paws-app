import { testVm } from "./vm-providers";
import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  failingIssueVmDeletesSteps,
  recordVmHostDisksSteps,
  reportHostIssueVmUnitsSteps,
  setIssueVmRunnerSteps,
  setWorkspacePayerSteps,
  type Db,
  type IssueVm,
  type IssueVmProvider,
  type IssueVmSpec,
  type Q,
} from "../src/db";
import {
  createProviderIssueVmDriver,
  createHostIssueVmDriver,
  createFakeIssueVmDriver,
  createIssueVmSweep,
  issueVmPlacementSteps,
  itemIssueVmStatusSteps,
  ISSUE_VM_DELETE_RETRY_MS,
  type PreparedIssueVms,
  type FakeIssueVmDriver,
} from "../src/issue-vm";
import { insertWorkItem, seed, withoutForeignKeys } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { seedSettings } from "./saved-settings";

const GIB = 1024 ** 3;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const runner = (id: string, lastSeenAt: () => number) => (q: Q) =>
  q.orm.insert(q.t.runner).values({
    id,
    workspaceId: "ws",
    ownerUserId: "owner",
    name: id,
    status: "active",
    createdAt: 0,
    lastSeenAt: lastSeenAt(),
  });

type World = {
  db: Db;
  clock: { t: number };
  driver: FakeIssueVmDriver;
  sweep: () => Promise<void>;
};

async function world(driver = createFakeIssueVmDriver()): Promise<World> {
  const { db, close } = await tempStore();
  closers.push(close);
  await withoutForeignKeys(db);
  await insertWorkItem(db, "PAS-1");
  const clock = { t: Date.now() };
  const size = { vmVcpus: 2, vmMemoryGb: 4, vmDiskGb: 30, reserveVcpus: 4, reserveMemoryGb: 8 };
  await seed(
    db,
    runner("host", () => clock.t),
    (q) =>
      q.orm
        .insert(q.t.runnerHostStatus)
        .values({ runnerId: "host", cpuCount: 16, memoryTotalBytes: 64 * GIB, reportedAt: 0 }),
    (q) =>
      q.orm
        .insert(q.t.vmHost)
        .values({ runnerId: "host", ...size, slotCap: null, updatedAt: 0, updatedBy: "owner" }),
  );
  const sweep = createIssueVmSweep(db, {
    drivers: { host: driver, "exe-dev": driver },
    now: () => clock.t,
  });
  return { db, clock, driver, sweep };
}

const place = (
  { db, clock }: World,
  itemId = "PAS-1",
  memberUserId = "owner",
  provider: IssueVmProvider = "host",
  packages: string[] = [],
  create = true,
  extra: Pick<IssueVmSpec, "probeAgent" | "probeProfiles"> & {
    resources?: { cpus: number; memory_gb: number };
  } = {},
) =>
  db.transaction((q) =>
    issueVmPlacementSteps(q, {
      workspaceId: "ws",
      memberUserId,
      itemId,
      providers: [provider],
      now: clock.t,
      repository: {
        kind: "repository",
        source: {
          name: "test/repo",
          read: () => ({ packages, ...(extra.resources ? { resources: extra.resources } : {}) }),
        },
      },
      create,
      ...(extra.probeAgent ? { probeAgent: extra.probeAgent } : {}),
      ...(extra.probeProfiles ? { probeProfiles: extra.probeProfiles } : {}),
    }),
  );

const vms = (db: Db) =>
  db.run((q) => q.all(q.orm.select().from(q.t.issueVm).orderBy(q.t.issueVm.id))) as Promise<
    IssueVm[]
  >;

const setState = (db: Db, state: string) =>
  seed(db, (q) => q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, "PAS-1")));

const ops = (w: World) => w.driver.calls.map((call) => `${call.op}:${call.name}`);

async function awakeVm(w: World) {
  await setState(w.db, "running");
  await place(w);
  await w.sweep();
  const [vm] = await vms(w.db);
  await w.db.run((q) => setIssueVmRunnerSteps(q, { id: vm!.id, runnerId: "vm-runner" }));
  expect(vm).toMatchObject({ state: "awake" });
  return vm!;
}

test("a merged item's VM sleeps, then wakes for its owner's next item at quota", async () => {
  const w = await world();
  await seedSettings(w.db, "[issue_vm]\nper_member = 1\nworkspace_max = 1\n");
  const vm = await awakeVm(w);
  await seed(
    w.db,
    runner("vm-runner", () => w.clock.t),
  );

  await setState(w.db, "merged");
  w.clock.t += 1;
  await w.sweep();
  expect(await vms(w.db)).toMatchObject([
    { id: vm.id, state: "asleep", deletedAt: null, stateAt: w.clock.t },
  ]);
  expect(ops(w)).toEqual([`create:${vm.id}`, `sleep:${vm.id}`]);
  await insertWorkItem(w.db, "PAS-2");
  w.clock.t += MINUTE;

  expect(await place(w, "PAS-2", "owner", "host", [], false)).toEqual({ prepare: true });
  expect(await vms(w.db)).toMatchObject([{ itemId: "PAS-1", want: "asleep" }]);
  expect(await place(w, "PAS-2")).toEqual({ wait: "Waiting for its issue VM to wake" });
  expect(await vms(w.db)).toMatchObject([
    { id: vm.id, itemId: "PAS-2", want: "awake", stateAt: w.clock.t, runnerId: "vm-runner" },
  ]);
  expect(await w.db.run((q) => itemIssueVmStatusSteps(q, "PAS-2", w.clock.t))).toMatchObject({
    phase: { phase: "waking", detail: "Reused issue VM" },
  });
  await w.sweep();
  expect(ops(w)).toEqual([`create:${vm.id}`, `sleep:${vm.id}`, `wake:${vm.id}`]);
  expect(await vms(w.db)).toMatchObject([{ id: vm.id, state: "awake" }]);
});

test.each(
  (["host", "exe-dev"] as const).flatMap((provider) =>
    [1, 2].flatMap((limit) => [true, false].map((hint) => ({ provider, limit, hint }))),
  ),
)(
  "a sleeping $provider VM created with probe hint $hint is reused at a limit of $limit",
  async ({ provider, limit, hint }) => {
    const w = await world();
    await seedSettings(w.db, `[issue_vm]\nper_member = ${limit}\nworkspace_max = ${limit}\n`);
    await setState(w.db, "running");
    const hints = (agent: string) =>
      hint ? { probeAgent: agent, probeProfiles: [{ agent, model: null }] } : {};
    await place(w, "PAS-1", "owner", provider, ["jq"], true, hints("claude"));
    await w.sweep();
    const [vm] = await vms(w.db);
    expect(vm).toMatchObject({
      state: "awake",
      spec: { packages: ["jq"], ...hints("claude") },
    });
    await w.db.run((q) => setIssueVmRunnerSteps(q, { id: vm!.id, runnerId: "vm-runner" }));
    await seed(
      w.db,
      runner("vm-runner", () => w.clock.t),
    );
    await setState(w.db, "merged");
    w.clock.t += 1;
    await w.sweep();
    await insertWorkItem(w.db, "PAS-2");
    w.clock.t += MINUTE;

    const probe = hints("codex");
    expect(await place(w, "PAS-2", "owner", provider, ["jq"], false, probe)).toEqual({
      prepare: true,
    });
    expect(await place(w, "PAS-2", "owner", provider, ["jq"], true, probe)).toEqual({
      wait: "Waiting for its issue VM to wake",
    });
    const rows = await vms(w.db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: vm!.id,
      itemId: "PAS-2",
      want: "awake",
      stateAt: w.clock.t,
    });
    expect(rows[0]!.spec).toEqual({
      vcpus: vm!.spec!.vcpus,
      memoryGb: vm!.spec!.memoryGb,
      diskGb: vm!.spec!.diskGb,
      packages: ["jq"],
      ...probe,
    });
    await w.sweep();
    expect(ops(w)).toEqual([`create:${vm!.id}`, `sleep:${vm!.id}`, `wake:${vm!.id}`]);
  },
);

test.each(["member", "payer", "provider", "packages", "size", "queued", "running", "revoked"])(
  "a %s mismatch requires a new VM",
  async (mismatch) => {
    const w = await world();
    const vm = await awakeVm(w);
    await seed(
      w.db,
      runner("vm-runner", () => w.clock.t),
    );
    await setState(w.db, "awaiting_input");
    await w.sweep();
    if (mismatch === "queued" || mismatch === "running") await setState(w.db, mismatch);
    if (mismatch === "revoked")
      await seed(w.db, (q) =>
        q.orm
          .update(q.t.runner)
          .set({ revokedAt: w.clock.t })
          .where(eq(q.t.runner.id, "vm-runner")),
      );
    await insertWorkItem(w.db, "PAS-2");
    if (mismatch === "payer")
      await w.db.transaction((q) =>
        setWorkspacePayerSteps(q, {
          workspaceId: "ws",
          userId: "owner",
          payer: "workspace",
          now: w.clock.t,
        }),
      );
    expect(
      await place(
        w,
        "PAS-2",
        mismatch === "member" ? "other" : "owner",
        mismatch === "provider" ? "exe-dev" : "host",
        mismatch === "packages" ? ["binutils"] : [],
        true,
        mismatch === "size" ? { resources: { cpus: 2, memory_gb: 4 } } : {},
      ),
    ).toEqual({ wait: "Waiting for its issue VM to be created" });
    expect((await vms(w.db)).sort((a, b) => a.itemId.localeCompare(b.itemId))).toMatchObject([
      { id: vm.id, itemId: "PAS-1", state: "asleep" },
      { itemId: "PAS-2", state: "creating" },
    ]);
  },
);

test("an ended item's sleeping VM leaves its owner's slot to work it can't serve", async () => {
  const w = await world();
  await seedSettings(w.db, "[issue_vm]\nper_member = 1\nworkspace_max = 1\n");
  const vm = await awakeVm(w);
  await seed(
    w.db,
    runner("vm-runner", () => w.clock.t),
  );
  await setState(w.db, "failed");
  w.clock.t += 1;
  await w.sweep();
  expect(await vms(w.db)).toMatchObject([{ id: vm.id, state: "asleep" }]);
  await insertWorkItem(w.db, "PAS-2");
  w.clock.t += 1;

  expect(await place(w, "PAS-2", "owner", "host", ["jq"], false)).toEqual({ prepare: true });
});

test("a sleeping VM of an item still waiting keeps its owner's slot", async () => {
  const w = await world();
  await seedSettings(w.db, "[issue_vm]\nper_member = 1\nworkspace_max = 1\n");
  await awakeVm(w);
  await setState(w.db, "awaiting_input");
  w.clock.t += 1;
  await w.sweep();
  await insertWorkItem(w.db, "PAS-2");
  w.clock.t += 1;

  expect(await place(w, "PAS-2", "owner", "host", ["jq"], false)).toEqual({
    wait: "Waiting for an issue VM: its owner already has 1 of 1",
  });
});

test("two simultaneous placements move the sleeping VM once and create one more", async () => {
  const w = await world();
  const vm = await awakeVm(w);
  await seed(
    w.db,
    runner("vm-runner", () => w.clock.t),
  );
  await setState(w.db, "cancelled");
  await w.sweep();
  await insertWorkItem(w.db, "PAS-2");
  await insertWorkItem(w.db, "PAS-3");
  await Promise.all([place(w, "PAS-2"), place(w, "PAS-3")]);
  const rows = await vms(w.db);
  expect(rows.map((row) => row.itemId).sort()).toEqual(["PAS-2", "PAS-3"]);
  const reused = rows.find((row) => row.id === vm.id);
  const created = rows.find((row) => row.id !== vm.id);
  expect(reused).toMatchObject({ id: vm.id, state: "asleep", want: "awake" });
  expect(created).toMatchObject({ state: "creating" });
  await w.sweep();
  expect(ops(w).slice(2).sort()).toEqual([`create:${created!.id}`, `wake:${vm.id}`]);
});

test("a VM is deleted after an hour asleep by default, and the resumed item gets a new one", async () => {
  const w = await world();
  const vm = await awakeVm(w);
  await setState(w.db, "awaiting_input");
  await w.sweep();
  expect((await vms(w.db))[0]).toMatchObject({ state: "asleep" });
  const sleptAt = (await vms(w.db))[0]!.stateAt;

  w.clock.t = sleptAt + 59 * MINUTE;
  await w.sweep();
  expect((await vms(w.db))[0]).toMatchObject({ state: "asleep" });

  w.clock.t = sleptAt + 61 * MINUTE;
  await w.sweep();
  expect((await vms(w.db))[0]).toMatchObject({ id: vm.id, state: "deleted" });
  expect(ops(w)).toEqual([`create:${vm.id}`, `sleep:${vm.id}`, `delete:${vm.id}`]);

  await setState(w.db, "running");
  await seed(w.db, (q) => q.orm.update(q.t.runner).set({ lastSeenAt: w.clock.t }));
  expect(await place(w)).toEqual({ wait: "Waiting for its issue VM to be created" });
  const [old, fresh, ...others] = await vms(w.db);
  expect(others).toEqual([]);
  expect(old).toMatchObject({ id: vm.id, state: "deleted" });
  expect(fresh).toMatchObject({ itemId: "PAS-1", state: "creating", hostRunnerId: "host" });
});

test("delete_after_hours in the saved settings sets how long a VM may sleep", async () => {
  const w = await world();
  await seedSettings(w.db, "[issue_vm]\ndelete_after_hours = 24\n");
  await awakeVm(w);
  await setState(w.db, "queued");
  await w.sweep();
  await setState(w.db, "awaiting_input");
  await w.sweep();
  const sleptAt = (await vms(w.db))[0]!.stateAt;
  w.clock.t = sleptAt + 23 * HOUR;
  await w.sweep();
  expect((await vms(w.db))[0]).toMatchObject({ state: "asleep" });

  w.clock.t = sleptAt + 25 * HOUR;
  await w.sweep();
  expect((await vms(w.db))[0]).toMatchObject({ state: "deleted" });
});

test("a failed delete stays deleting with its failure, shows as failing and retries", async () => {
  const w = await world();
  const vm = await awakeVm(w);
  w.driver.aroundNext("delete", async () => {
    throw new Error("The VM host refused the delete");
  });
  await setState(w.db, "merged");
  await w.sweep();
  w.clock.t += HOUR;
  await w.sweep();
  expect((await vms(w.db))[0]).toMatchObject({
    state: "deleting",
    failure: "The VM host refused the delete",
    deadlineAt: w.clock.t + ISSUE_VM_DELETE_RETRY_MS,
  });
  expect(await w.db.run((q) => failingIssueVmDeletesSteps(q, "ws"))).toMatchObject([
    { id: vm.id, itemId: "PAS-1", failure: "The VM host refused the delete" },
  ]);
  await seed(w.db, (q) =>
    q.orm.update(q.t.runner).set({ lastSeenAt: w.clock.t }).where(eq(q.t.runner.id, "host")),
  );
  expect(await place(w)).toEqual({ wait: "Waiting for its old issue VM to be deleted" });

  await w.sweep();
  expect(ops(w).filter((op) => op.startsWith("delete"))).toHaveLength(1);

  w.clock.t += ISSUE_VM_DELETE_RETRY_MS;
  await w.sweep();
  expect((await vms(w.db))[0]).toMatchObject({ state: "deleted", failure: null });
  expect(ops(w).filter((op) => op.startsWith("delete"))).toHaveLength(2);
  expect(await w.db.run((q) => failingIssueVmDeletesSteps(q, "ws"))).toEqual([]);
});

test("a provider 404 for the VM id Paws holds counts as deleted", async () => {
  const removed: string[] = [];
  const boat: Pick<PreparedIssueVms, "create" | "sleep" | "wake" | "remove"> = {
    create: () => Promise.reject(new Error("not used")),
    sleep: () => Promise.resolve(),
    wake: () => Promise.resolve(),
    remove: async (name) => {
      removed.push(name);
      return "missing";
    },
  };
  const { db, close } = await tempStore();
  closers.push(close);
  await withoutForeignKeys(db);
  await insertWorkItem(db, "PAS-1");
  const now = Date.now();
  await seed(db, (q) =>
    q.orm.insert(q.t.issueVm).values({
      id: "01KBOAT0000000000000000000",
      workspaceId: "ws",
      itemId: "PAS-1",
      memberUserId: "owner",
      provider: "boat",
      state: "asleep",
      want: "asleep",
      createdAt: now,
      stateAt: now,
    }),
  );
  await setState(db, "merged");
  const driver = createProviderIssueVmDriver(testVm("boat"), boat, {
    store: db,
    getVm: () => Promise.reject(new Error("not used")),
    snapshot: () => "paws-base",
    mintToken: () => Promise.reject(new Error("not used")),
  });
  await createIssueVmSweep(db, { drivers: { boat: driver }, now: () => now + HOUR })();
  expect(removed).toEqual(["paws-01kboat0000000000000000000"]);
  expect((await vms(db))[0]).toMatchObject({ state: "deleted", failure: null });
});

async function hostDelete(disks: { now: string[] | undefined }) {
  const { db, close } = await tempStore();
  closers.push(close);
  await withoutForeignKeys(db);
  await insertWorkItem(db, "PAS-1");
  const id = "01KHOST0000000000000000000";
  let clock = Date.now();
  await seed(
    db,
    runner("host", () => clock),
    (q) =>
      q.orm.insert(q.t.issueVm).values({
        id,
        workspaceId: "ws",
        itemId: "PAS-1",
        memberUserId: "owner",
        provider: "host",
        hostRunnerId: "host",
        state: "deleting",
        createdAt: clock,
        stateAt: clock,
      }),
  );
  let polls = 0;
  const stuck = new AbortController();
  const driver = createHostIssueVmDriver({
    store: db,
    now: () => clock,
    wait: async () => {
      clock += 1;
      polls += 1;
      if (polls === 5) stuck.abort(new Error("The disk was not reported gone"));
      await db.transaction(function* (q) {
        yield* reportHostIssueVmUnitsSteps(q, { hostRunnerId: "host", running: [], now: clock });
        if (disks.now !== undefined)
          yield* recordVmHostDisksSteps(q, {
            runnerId: "host",
            disks: disks.now,
            reportedAt: clock,
          });
      });
    },
  });
  const attempt = (signal = stuck.signal) => driver.delete(id, { generation: 0, signal });
  return { db, id, attempt, polls: () => polls };
}

test("a host delete succeeds only once the host reports the unit stopped and the disk gone", async () => {
  const disks: { now: string[] | undefined } = { now: [] };
  const host = await hostDelete(disks);
  disks.now = [host.id];
  await expect(host.attempt()).rejects.toThrow("The disk was not reported gone");
  expect(host.polls()).toBe(5);
  disks.now = [];
  await host.attempt(new AbortController().signal);
  expect((await vms(host.db))[0]).toMatchObject({ unitRunning: false });
});

test("a host that reports no disks never confirms the delete, so it keeps retrying", async () => {
  const host = await hostDelete({ now: undefined });
  await expect(host.attempt()).rejects.toThrow("The disk was not reported gone");
  expect(host.polls()).toBe(5);
  expect((await vms(host.db))[0]).toMatchObject({ state: "deleting", unitRunning: false });
});
