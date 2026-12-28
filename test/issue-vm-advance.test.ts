import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { FakeClock } from "../src/core";
import { enqueueJobOnce, JobLoop, listJobs, type Db, type IssueVm } from "../src/db";
import {
  createFakeIssueVmDriver,
  createIssueVmSweep,
  createStartQueue,
  ISSUE_VM_ADVANCE_JOB,
  ISSUE_VM_SWEEP_EVERY_MS,
  ISSUE_VM_SWEEP_JOB,
  issueVmAdvanceJobVm,
  requestIssueVmAsleepSteps,
  requestIssueVmAwakeSteps,
  type FakeIssueVmDriver,
  type IssueVmDriver,
  type IssueVmDrivers,
} from "../src/issue-vm";
import { describePglite, withoutForeignKeys, type PgliteTestDb } from "./pglite-fixtures";
import { waitFor } from "./wait-for";

const NOW = 1_000 * 86_400_000;

const opened: PgliteTestDb[] = [];
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
  for (const handle of opened.splice(0)) await handle.close();
});

type World = { db: Db; clock: FakeClock; driver: FakeIssueVmDriver };

async function world(connect: () => Promise<PgliteTestDb>): Promise<World> {
  const handle = await connect();
  opened.push(handle);
  await withoutForeignKeys(handle.db);
  return { db: handle.db, clock: new FakeClock(NOW), driver: createFakeIssueVmDriver() };
}

function worker(w: World, name: string, drivers: IssueVmDrivers = { host: w.driver }) {
  const sweep = createIssueVmSweep(w.db, { drivers, now: () => w.clock.now() });
  const loop = new JobLoop(w.db, w.clock, { workerId: name, concurrency: 2, pollMs: 1 });
  loop.register(ISSUE_VM_SWEEP_JOB, () => sweep());
  loop.register(ISSUE_VM_ADVANCE_JOB, async (job) => {
    const vmId = issueVmAdvanceJobVm(job.payload);
    if (vmId !== null) await sweep.start(vmId);
  });
  const controller = new AbortController();
  const running = loop.run(controller.signal);
  const stop = async () => {
    controller.abort();
    await sweep.stop();
    await running;
  };
  stops.push(stop);
  return { sweep, stop };
}

function request(w: World, itemId: string, provider: "host" | "exe-dev" = "host") {
  return w.db.transaction((q) =>
    requestIssueVmAwakeSteps(q, {
      workspaceId: "acme",
      itemId,
      memberUserId: `member-${itemId}`,
      provider,
      now: w.clock.now(),
    }),
  );
}

async function vmOf(db: Db, itemId: string): Promise<IssueVm> {
  const rows = await db.run((q) => q.all(q.orm.select().from(q.t.issueVm)));
  return rows.find((row) => row.itemId === itemId) as IssueVm;
}

function calls(driver: FakeIssueVmDriver, op: string, name: string) {
  return driver.calls.filter((call) => call.op === op && call.name === name);
}

function expectOnePerGeneration(driver: FakeIssueVmDriver) {
  const keys = driver.calls
    .filter((call) => call.op !== "reconcile")
    .map((call) => `${call.op} ${call.name} ${call.generation}`);
  expect(new Set(keys).size).toBe(keys.length);
}

function hold(driver: FakeIssueVmDriver, op: "create" | "wake") {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  driver.aroundNext(op, async (run) => {
    entered.resolve();
    await release.promise;
    return run();
  });
  return { entered: entered.promise, release: () => release.resolve() };
}

const settled = (db: Db, itemId: string, state: string) => async () => {
  const vm = await vmOf(db, itemId);
  return vm?.state === state && vm.operation === null;
};

async function recurringSweep(w: World) {
  await enqueueJobOnce(w.db, {
    queue: ISSUE_VM_SWEEP_JOB,
    jobKey: ISSUE_VM_SWEEP_JOB,
    recurringEveryMs: ISSUE_VM_SWEEP_EVERY_MS,
    now: w.clock.now(),
  });
}

describePglite((connect) => {
  test("a VM requested while another is still being created starts before that one finishes", async () => {
    const w = await world(connect);
    await recurringSweep(w);
    worker(w, "one");
    worker(w, "two");
    const held = hold(w.driver, "create");
    const a = await request(w, "item-a");
    await held.entered;
    w.clock.advance(1_000);
    const b = await request(w, "item-b");
    expect(a).toMatchObject({ ok: true, vm: { state: "creating" } });
    expect(b).toMatchObject({ ok: true, vm: { state: "creating" } });
    await waitFor(settled(w.db, "item-b", "awake"), { what: "B created" });
    expect(await vmOf(w.db, "item-a")).toMatchObject({ state: "creating", operation: "create" });
    w.clock.advance(ISSUE_VM_SWEEP_EVERY_MS);
    await waitFor(async () => (await listJobs(w.db)).some((job) => job.fireCount >= 1), {
      what: "the recurring sweep fired",
    });
    held.release();
    await waitFor(settled(w.db, "item-a", "awake"), { what: "A created" });
    const ids = [(await vmOf(w.db, "item-a")).id, (await vmOf(w.db, "item-b")).id];
    expect(ids.map((id) => calls(w.driver, "create", id).length)).toEqual([1, 1]);
    expectOnePerGeneration(w.driver);
  });

  test("a VM woken while another is still waking starts before that one finishes", async () => {
    const w = await world(connect);
    worker(w, "one");
    worker(w, "two");
    await request(w, "item-a");
    await request(w, "item-b");
    await waitFor(settled(w.db, "item-a", "awake"));
    await waitFor(settled(w.db, "item-b", "awake"));
    for (const itemId of ["item-a", "item-b"])
      await w.db.transaction((q) => requestIssueVmAsleepSteps(q, { itemId, now: w.clock.now() }));
    await createIssueVmSweep(w.db, { drivers: { host: w.driver }, now: () => w.clock.now() })();
    expect(await vmOf(w.db, "item-a")).toMatchObject({ state: "asleep", operation: null });
    expect(await vmOf(w.db, "item-b")).toMatchObject({ state: "asleep", operation: null });
    const held = hold(w.driver, "wake");
    w.clock.advance(1_000);
    await request(w, "item-a");
    await held.entered;
    w.clock.advance(1_000);
    await request(w, "item-b");
    await waitFor(settled(w.db, "item-b", "awake"), { what: "B woken" });
    expect(await vmOf(w.db, "item-a")).toMatchObject({ state: "asleep", operation: "wake" });
    held.release();
    await waitFor(settled(w.db, "item-a", "awake"), { what: "A woken" });
    const ids = [(await vmOf(w.db, "item-a")).id, (await vmOf(w.db, "item-b")).id];
    expect(ids.map((id) => calls(w.driver, "wake", id).length)).toEqual([1, 1]);
    expectOnePerGeneration(w.driver);
  });

  test("concurrent advance jobs and sweeps on two workers claim each operation once", async () => {
    const w = await world(connect);
    const one = worker(w, "one");
    const two = worker(w, "two");
    const held = hold(w.driver, "create");
    await request(w, "item-a");
    await held.entered;
    const { id } = await vmOf(w.db, "item-a");
    await Promise.all([one.sweep(), two.sweep(), one.sweep.start(id), two.sweep.start(id)]);
    held.release();
    await waitFor(settled(w.db, "item-a", "awake"));
    await Promise.all([one.sweep(), two.sweep()]);
    expect(calls(w.driver, "create", id)).toHaveLength(1);
    expectOnePerGeneration(w.driver);
  });

  test("a restart runs the advance job left pending, and the sweep recovers a VM with none", async () => {
    const w = await world(connect);
    await request(w, "item-a");
    const pending = await listJobs(w.db);
    expect(pending.map((job) => [job.queue, job.status])).toEqual([
      [ISSUE_VM_ADVANCE_JOB, "pending"],
    ]);
    const restarted = worker(w, "restarted");
    await waitFor(settled(w.db, "item-a", "awake"), { what: "A created after restart" });
    await restarted.stop();

    await request(w, "item-b");
    await w.db.run((q) => q.exec(q.orm.delete(q.t.job).where(eq(q.t.job.status, "pending"))));
    await createIssueVmSweep(w.db, { drivers: { host: w.driver }, now: () => w.clock.now() })();
    expect(await vmOf(w.db, "item-b")).toMatchObject({ state: "awake", operation: null });
    expectOnePerGeneration(w.driver);
  });

  test("a refused request schedules nothing", async () => {
    const w = await world(connect);
    const ask = (itemId: string) =>
      w.db.transaction((q) =>
        requestIssueVmAwakeSteps(q, {
          workspaceId: "acme",
          itemId,
          memberUserId: "ada",
          provider: "host",
          now: w.clock.now(),
        }),
      );
    await ask("item-a");
    await ask("item-b");
    expect(await ask("item-c")).toMatchObject({
      ok: false,
      reason: "refused",
      refusal: { reason: "member_limit" },
    });
    expect(await listJobs(w.db)).toHaveLength(2);
  });

  test("a provider's start limit holds only that provider's starts", async () => {
    const w = await world(connect);
    const sleeps: { until: number; wake: () => void }[] = [];
    const queue = createStartQueue({
      startsPerMinute: 1,
      clock: {
        now: () => w.clock.now(),
        sleep: (ms) =>
          new Promise<void>((wake) => void sleeps.push({ until: w.clock.now() + ms, wake })),
      },
    });
    const limited = createFakeIssueVmDriver();
    const throttled: IssueVmDriver = {
      ...limited,
      create: (name, call) => queue.start("exe-dev", () => limited.create(name, call)),
    };
    worker(w, "one", { host: w.driver, "exe-dev": throttled });
    await request(w, "item-a", "exe-dev");
    await waitFor(settled(w.db, "item-a", "awake"), { what: "the first exe.dev VM" });
    await request(w, "item-b", "exe-dev");
    await waitFor(() => sleeps.length === 1, { what: "the second exe.dev start to wait" });
    await request(w, "item-c");
    await waitFor(settled(w.db, "item-c", "awake"), { what: "the host VM" });
    expect(await vmOf(w.db, "item-b")).toMatchObject({ state: "creating", operation: "create" });
    expect(limited.calls.filter((call) => call.op === "create")).toHaveLength(1);
    w.clock.advance(60_000);
    for (const sleep of sleeps.splice(0)) if (sleep.until <= w.clock.now()) sleep.wake();
    await waitFor(settled(w.db, "item-b", "awake"), { what: "the throttled exe.dev VM" });
    expect(limited.calls.filter((call) => call.op === "create")).toHaveLength(2);
  });
});
