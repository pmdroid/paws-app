import { afterEach, expect, spyOn, test } from "bun:test";
import { createPluginRegistry, PLUGIN_API_VERSION } from "../src/plugins";
import { eq } from "drizzle-orm";
import {
  issueVmsInUseSteps,
  moveIssueVmSteps,
  recordRunnerSignInsSteps,
  setIssueVmRunnerSteps,
  type Db,
  type IssueVm,
} from "../src/db";
import {
  recordIssueVmSteps,
  WakeCheckError,
  createFakeIssueVmDriver,
  createIssueVmLifecycle,
  createIssueVmSweep,
  requestIssueVmAsleepSteps,
  requestIssueVmAwakeSteps,
  type FakeIssueVmDriver,
  type IssueVmLifecycleOptions,
} from "../src/issue-vm";
import { setJournalSink } from "../src/journal";
import {
  describePglite,
  insertWorkItem,
  seed,
  withoutForeignKeys,
  type PgliteTestDb,
} from "./pglite-fixtures";
import { waitFor } from "./wait-for";
import type { WorkItemState } from "../src/core";

const NOW = 1_000 * 86_400_000;

const opened: PgliteTestDb[] = [];
const restores: (() => void)[] = [];
afterEach(async () => {
  for (const restore of restores.splice(0)) restore();
  for (const handle of opened.splice(0)) await handle.close();
});

type World = { db: Db; driver: FakeIssueVmDriver; clock: { t: number }; lines: string[] };

async function world(connect: () => Promise<PgliteTestDb>): Promise<World> {
  const handle = await connect();
  opened.push(handle);
  await withoutForeignKeys(handle.db);
  const lines: string[] = [];
  restores.push(setJournalSink((line) => lines.push(line)));
  return { db: handle.db, driver: createFakeIssueVmDriver(), clock: { t: NOW }, lines };
}

function awake({ db, clock }: World) {
  return db.transaction((q) =>
    requestIssueVmAwakeSteps(q, {
      workspaceId: "acme",
      itemId: "item-1",
      memberUserId: "ada",
      provider: "host",
      now: clock.t,
    }),
  );
}

const asleep = ({ db, clock }: World) =>
  db.transaction((q) => requestIssueVmAsleepSteps(q, { itemId: "item-1", now: clock.t }));

function sweep(w: World, deadlineMs?: IssueVmLifecycleOptions["deadlineMs"]) {
  w.clock.t += 1;
  return createIssueVmLifecycle(w.db, {
    drivers: { host: w.driver },
    now: () => w.clock.t,
    deadlineMs,
  }).sweep();
}

async function row(db: Db): Promise<IssueVm> {
  const [found] = await db.run((q) => q.all(q.orm.select().from(q.t.issueVm)));
  return found as IssueVm;
}

const ops = (w: World) => w.driver.calls.map((call) => call.op);

async function awakeVm(w: World) {
  await awake(w);
  await sweep(w);
  expect(await row(w.db)).toMatchObject({ state: "awake", operation: null });
}

async function asleepVm(w: World) {
  await awakeVm(w);
  await asleep(w);
  await sweep(w);
  expect(await row(w.db)).toMatchObject({ state: "asleep", operation: null });
}

describePglite((connect) => {
  test("an installed VM saves snapshot state on sleep and keeps its remote ID after uninstall", async () => {
    const w = await world(connect);
    await insertWorkItem(w.db, "item-1", NOW);
    const registry = createPluginRegistry([
      {
        definition: {
          kind: "vm-provider",
          name: "fixture",
          apiVersion: PLUGIN_API_VERSION,
          implementationVersion: "1",
          needs: [],
          settings: {
            schemaVersion: 1,
            scope: "workspace",
            schema: { type: "object" },
            secrets: [{ id: "token", credentialKind: "api-token", label: "Key" }],
          },
        },
      },
    ]);
    const input = {
      workspaceId: "acme",
      itemId: "item-1",
      memberUserId: "ada",
      provider: "fixture",
      now: NOW,
    };
    await expect(w.db.run((q) => recordIssueVmSteps(q, input))).rejects.toThrow("not installed");
    await expect(
      w.db.run((q) =>
        recordIssueVmSteps(q, {
          ...input,
          registry,
          providerState: { version: 1, refs: { secret: "unsafe" } },
        }),
      ),
    ).rejects.toThrow("Invalid VM provider state");
    const id = await w.db.run((q) => recordIssueVmSteps(q, { ...input, registry }));
    const state = { version: 1, refs: { snapshot: "snap-1" } };
    const lifecycle = createIssueVmLifecycle(w.db, {
      drivers: {
        fixture: {
          ...w.driver,
          async sleep(_, call) {
            call.saveState!(state);
          },
        },
      },
      now: () => w.clock.t,
    });
    await lifecycle.sweep();
    await asleep(w);
    await lifecycle.sweep();
    expect(await row(w.db)).toMatchObject({ state: "asleep", providerState: state });
    await w.db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.issueVm)
          .set({ state: "deleting", providerVmId: "remote-1" })
          .where(eq(q.t.issueVm.id, id)),
      ),
    );
    await createIssueVmSweep(w.db, { drivers: {}, now: () => w.clock.t })();
    expect(await row(w.db)).toMatchObject({
      providerVmId: "remote-1",
      providerState: state,
      state: "deleting",
      deletedAt: null,
      failure: expect.stringContaining("Restore the provider"),
    });
  });
  test.each(["boat", "exe-dev", "hetzner", "host"])(
    "persists versioned %s resource identifiers",
    async (provider) => {
      const w = await world(connect);
      const providerState = { version: 2, refs: { image: "img-1", generation: 4 } };
      await w.db.run((q) =>
        recordIssueVmSteps(q, {
          workspaceId: "acme",
          itemId: "item-1",
          memberUserId: "ada",
          provider,
          providerState,
          now: NOW,
        }),
      );
      expect((await row(w.db)).providerState).toEqual(providerState);
    },
  );
  test.each(["create", "wake", "sleep"] as const)("shutdown releases a claimed %s", async (op) => {
    const w = await world(connect);
    await insertWorkItem(w.db, "item-1", NOW);
    if (op === "wake") await asleepVm(w);
    if (op === "sleep") await awakeVm(w);
    if (op === "sleep") await asleep(w);
    else await awake(w);
    const options = { drivers: { host: w.driver }, now: () => w.clock.t };
    const owner = createIssueVmSweep(w.db, options);
    const started = Promise.withResolvers<AbortSignal>();
    const late = Promise.withResolvers<void>();
    w.driver.aroundNext(op, (_, signal) => {
      started.resolve(signal);
      return op === "sleep" ? late.promise : new Promise(() => undefined);
    });
    const running = owner();
    const signal = await started.promise;
    const claimed = await row(w.db);
    const next = createIssueVmLifecycle(w.db, options);
    await next.sweep();
    expect(await row(w.db)).toEqual(claimed);
    await owner.stop();
    await running;
    expect(signal.aborted).toBe(true);
    const released = await row(w.db);
    expect(released).toMatchObject({
      state: "unknown",
      operation: op,
      deadlineAt: w.clock.t,
      generation: claimed.generation + 1,
      failure: `Paws stopped during ${op}`,
    });
    if (op === "sleep") {
      late.resolve();
      await waitFor(() => w.lines.some((line) => line.includes("reason=stale")));
      expect(await row(w.db)).toEqual(released);
    }
    const verified: string[] = [];
    w.driver.recheckWake = async (id) => {
      verified.push(id);
    };
    w.driver.vms.set(released.id, op === "sleep" ? "off" : "on");
    w.clock.t += 1;
    await next.sweep();
    expect(await row(w.db)).toMatchObject({
      state: op === "create" ? "failed" : op === "sleep" ? "asleep" : "awake",
      operation: null,
    });
    expect(verified).toEqual(op === "wake" ? [released.id] : []);
    if (op !== "create") return;
    await createIssueVmSweep(w.db, options)();
    expect(w.driver.vms.has(released.id)).toBe(false);
    expect(ops(w).slice(-2)).toEqual(["reconcile", "delete"]);
    await next.sweep();
    expect(w.driver.vms.size).toBe(1);
    expect(ops(w).at(-1)).toBe("create");
  });

  test.each(["rejected", "stalled"])(
    "shutdown logs a %s release and preserves the claim",
    async (failure) => {
      const w = await world(connect);
      await awake(w);
      const owner = createIssueVmLifecycle(w.db, {
        drivers: { host: w.driver },
        now: () => w.clock.t,
      });
      w.driver.aroundNext("create", () => new Promise(() => undefined));
      const running = owner.sweep();
      await waitFor(() => ops(w).includes("create"));
      const claimed = await row(w.db);
      const error = new Error(`release ${failure}`);
      const expired = new AbortController();
      const timer = spyOn(AbortSignal, "timeout").mockReturnValueOnce(expired.signal);
      const begin = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const settled = Promise.withResolvers<void>();
      const db = w.db.transaction;
      const transaction = spyOn(w.db, "transaction").mockImplementationOnce(async (body) => {
        entered.resolve();
        if (failure === "rejected") throw error;
        await begin.promise;
        try {
          return await db(body);
        } finally {
          settled.resolve();
        }
      });
      restores.push(
        () => timer.mockRestore(),
        () => transaction.mockRestore(),
      );
      const stopping = owner.stop();
      if (failure === "stalled") {
        await entered.promise;
        expired.abort(error);
      }
      await stopping;
      if (failure === "stalled") {
        begin.resolve();
        await settled.promise;
      }
      await running;
      expect(await row(w.db)).toEqual(claimed);
      expect(w.lines).toContain(
        `issue_vm_release_failed vm=${claimed.id} error="${error.message}"`,
      );
    },
  );

  test("creates, sleeps and wakes the VM, passing each call the record's generation", async () => {
    const w = await world(connect);
    expect(await awake(w)).toMatchObject({ ok: true, ready: false, vm: { state: "creating" } });
    await sweep(w);
    expect(await awake(w)).toMatchObject({ ok: true, ready: true, vm: { state: "awake" } });
    expect(await asleep(w)).toBe(true);
    await sweep(w);
    expect(w.driver.vms.get((await row(w.db)).id)).toBe("off");
    await awake(w);
    await sweep(w);
    expect(await row(w.db)).toMatchObject({ state: "awake", want: "awake", generation: 6 });
    expect(w.driver.calls.map(({ op, generation }) => [op, generation])).toEqual([
      ["create", 1],
      ["sleep", 3],
      ["wake", 5],
    ]);
    const awakes = await w.db.run((q) =>
      q.all(q.orm.select().from(q.t.issueVmAwake).orderBy(q.t.issueVmAwake.startedAt)),
    );
    expect(awakes.map((spell) => spell.endedAt === null)).toEqual([false, true]);
  });

  test("a VM sleeps only once its runner runs nothing and says, after its last turn, that nothing is left", async () => {
    const w = await world(connect);
    await awakeVm(w);
    const { id } = await row(w.db);
    const work = { runId: "run", runnerId: "vm-runner", workspaceId: "acme", generation: 1 };
    await w.db.run((q) =>
      q.exec(
        q.orm.insert(q.t.runner).values({
          ...{ id: "vm-runner", workspaceId: "acme", ownerUserId: "ada", name: "vm-runner" },
          ...{ status: "active", createdAt: 0 },
        }),
      ),
    );
    await w.db.run((q) => setIssueVmRunnerSteps(q, { id, runnerId: "vm-runner" }));
    const beat = (left: string[] = []) =>
      w.db.run((q) => recordRunnerSignInsSteps(q, "vm-runner", left, w.clock.t));
    const kept = async () => {
      await sweep(w);
      expect(await row(w.db)).toMatchObject({ state: "awake", want: "asleep", operation: null });
    };
    expect(await asleep(w)).toBe(true);
    await kept();
    await beat();
    await w.db.run((q) =>
      q.exec(
        q.orm.insert(q.t.runnerWork).values({
          ...work,
          runnerFence: 0,
          commandId: "command",
          leaseUntil: w.clock.t + 60_000,
        }),
      ),
    );
    await kept();
    w.clock.t += 1;
    const ended = w.clock.t;
    await w.db.run((q) =>
      q.exec(q.orm.update(q.t.runnerWork).set({ endedAt: ended, teardownConfirmedAt: ended })),
    );
    await kept();
    await beat(["binding-1/.claude/.credentials.json"]);
    await kept();
    expect(ops(w)).toEqual(["create"]);
    await beat();
    await sweep(w);
    expect(await row(w.db)).toMatchObject({ state: "asleep", want: "asleep" });
    expect(ops(w)).toEqual(["create", "sleep"]);
  });

  test("a result after the deadline is ignored and the record becomes unknown", async () => {
    const w = await world(connect);
    const { vm } = (await awake(w)) as { vm: IssueVm };
    w.driver.aroundNext("create", async (run) => {
      w.clock.t += 16 * 60_000;
      return run();
    });
    w.driver.aroundNext("reconcile", () => new Promise(() => undefined));
    await sweep(w, { reconcile: 10 });
    expect(await row(w.db)).toMatchObject({
      id: vm.id,
      state: "unknown",
      operation: "create",
      failure: "The VM was not created before its deadline",
    });
    expect(
      w.lines.some(
        (line) => line.includes("issue_vm_result_ignored") && line.includes("reason=late"),
      ),
    ).toBe(true);
  });

  test("a create that missed its deadline with no runner fails instead of settling asleep", async () => {
    const w = await world(connect);
    const { vm } = (await awake(w)) as { vm: IssueVm };
    w.driver.aroundNext("create", async (run) => {
      w.clock.t += 16 * 60_000;
      return run();
    });
    w.driver.aroundNext("reconcile", () => new Promise(() => undefined));
    await sweep(w, { reconcile: 10 });
    expect(await row(w.db)).toMatchObject({ id: vm.id, state: "unknown", operation: "create" });
    w.driver.vms.set(vm.id, "off");
    await sweep(w);
    expect(await row(w.db)).toMatchObject({
      id: vm.id,
      state: "failed",
      operation: null,
      runnerId: null,
      failure: "The VM was not created before its deadline",
    });
    expect(ops(w).filter((op) => op === "wake")).toEqual([]);
  });

  test("a call that misses its deadline is aborted, and the sweep reconciles it to the provider's state", async () => {
    const w = await world(connect);
    await awakeVm(w);
    await asleep(w);
    let signal: AbortSignal | null = null;
    w.driver.aroundNext("sleep", (_run, given) => {
      signal = given;
      return new Promise(() => undefined);
    });
    w.driver.aroundNext("reconcile", () => new Promise(() => undefined));
    await sweep(w, { sleep: 20, reconcile: 10 });
    expect(signal!.aborted).toBe(true);
    expect(await row(w.db)).toMatchObject({ state: "unknown", operation: "sleep" });
    const { id } = await row(w.db);
    w.driver.vms.set(id, "off");
    await sweep(w);
    expect(await row(w.db)).toMatchObject({ state: "asleep", operation: null, failure: null });
    expect(ops(w).slice(-3)).toEqual(["sleep", "reconcile", "reconcile"]);
  });

  test("losing the wake reply after power-on cannot skip network and storage checks", async () => {
    const w = await world(connect);
    await asleepVm(w);
    await awake(w);
    w.driver.aroundNext("wake", async (run) => {
      run();
      throw new Error("lost response");
    });
    w.driver.recheckWake = async () => {
      throw new WakeCheckError("unverified wake");
    };
    await sweep(w);
    expect(await row(w.db)).toMatchObject({ state: "failed", failure: "unverified wake" });
  });

  test("a VM awake after its wake deadline passed reconciles to failed", async () => {
    const w = await world(connect);
    await asleepVm(w);
    await awake(w);
    w.driver.aroundNext("wake", async (run) => {
      w.clock.t += 3 * 60_000;
      return run();
    });
    await sweep(w);
    expect(w.driver.vms.get((await row(w.db)).id)).toBe("on");
    expect(await row(w.db)).toMatchObject({ state: "failed", operation: null });
    expect((await row(w.db)).failure).toContain("wake deadline");
    expect(ops(w).slice(-2)).toEqual(["wake", "reconcile"]);
  });

  test("a result for an older generation is ignored", async () => {
    const w = await world(connect);
    await awakeVm(w);
    await asleep(w);
    let release = () => {};
    const open = new Promise<void>((resolve) => (release = resolve));
    let reached = () => {};
    const atGate = new Promise<void>((resolve) => (reached = resolve));
    w.driver.aroundNext("sleep", async (run) => (reached(), await open, run()));
    const running = sweep(w);
    await atGate;
    const newer = (await row(w.db)).generation + 5;
    await w.db.run((q) => q.exec(q.orm.update(q.t.issueVm).set({ generation: newer })));
    release();
    await running;
    expect(await row(w.db)).toMatchObject({
      state: "awake",
      operation: "sleep",
      generation: newer,
    });
    expect(
      w.lines.some(
        (line) => line.includes("issue_vm_result_ignored") && line.includes("reason=stale"),
      ),
    ).toBe(true);
  });

  test("a failed record is not advanced", async () => {
    const w = await world(connect);
    await asleepVm(w);
    w.driver.vms.clear();
    await awake(w);
    await sweep(w);
    const failed = await row(w.db);
    expect(failed).toMatchObject({ state: "failed" });
    const calls = w.driver.calls.length;
    expect(await awake(w)).toMatchObject({ ok: false, reason: "failed" });
    expect(await asleep(w)).toBe(false);
    await sweep(w);
    const set = { state: "awake" as const };
    const now = w.clock.t;
    const moved = await w.db.run((q) =>
      moveIssueVmSteps(q, { id: failed.id, generation: failed.generation, set, now }),
    );
    expect(moved).toBe(false);
    expect(w.driver.calls.length).toBe(calls);
    expect(await row(w.db)).toEqual(failed);
  });

  const setItemState = (w: World, state: WorkItemState) =>
    w.db.run((q) =>
      q.exec(q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, "item-1"))),
    );
  const inUse = (w: World) =>
    w.db.run((q) => issueVmsInUseSteps(q, { workspaceId: "acme", memberUserId: "ada" }));
  const vmRows = async (w: World) =>
    (await w.db.run((q) =>
      q.all(q.orm.select().from(q.t.issueVm).orderBy(q.t.issueVm.createdAt, q.t.issueVm.id)),
    )) as IssueVm[];
  const release = (w: World, id: string) =>
    seed(w.db, (q) =>
      q.orm
        .update(q.t.issueVm)
        .set({ want: "asleep", wantAt: w.clock.t, releasedAt: w.clock.t })
        .where(eq(q.t.issueVm.id, id)),
    );
  const sweepAll = (w: World) => {
    w.clock.t += 1;
    return createIssueVmSweep(w.db, { drivers: { host: w.driver }, now: () => w.clock.t })();
  };

  test("an item cancelled before the first sweep retires its reservation without a provider call", async () => {
    const w = await world(connect);
    await insertWorkItem(w.db, "item-1", NOW);
    const { vm } = (await awake(w)) as { vm: IssueVm };
    expect(await inUse(w)).toBe(1);
    await setItemState(w, "cancelled");
    await sweepAll(w);
    await sweepAll(w);
    expect(ops(w)).toEqual([]);
    expect(await row(w.db)).toMatchObject({
      id: vm.id,
      state: "deleted",
      operation: null,
      deletedAt: w.clock.t - 1,
    });
    expect(await inUse(w)).toBe(0);
    expect(w.lines).toContain(`issue_vm_retired vm=${vm.id} item=item-1 reason=item_ended`);

    await setItemState(w, "queued");
    const resumed = (await awake(w)) as { vm: IssueVm };
    expect(resumed.vm).toMatchObject({ state: "creating" });
    expect(resumed.vm.id).not.toBe(vm.id);
    await sweepAll(w);
    expect(ops(w)).toEqual(["create"]);
    expect(await awake(w)).toMatchObject({ ok: true, ready: true, vm: { id: resumed.vm.id } });
  });

  test("a reservation released to the owner runner before the first sweep is retired without a provider call", async () => {
    const w = await world(connect);
    await insertWorkItem(w.db, "item-1", NOW);
    const { vm } = (await awake(w)) as { vm: IssueVm };
    await release(w, vm.id);
    await sweepAll(w);
    await sweepAll(w);
    expect(ops(w)).toEqual([]);
    expect(await row(w.db)).toMatchObject({ id: vm.id, state: "deleted", operation: null });
    expect(await inUse(w)).toBe(0);
    expect(w.lines).toContain(`issue_vm_retired vm=${vm.id} item=item-1 reason=released`);
  });

  test("an unreleased reservation for a live item is still created", async () => {
    const w = await world(connect);
    await insertWorkItem(w.db, "item-1", NOW);
    await awake(w);
    await setItemState(w, "running");
    await sweepAll(w);
    expect(ops(w)).toEqual(["create"]);
    expect(await row(w.db)).toMatchObject({ state: "awake", want: "awake", operation: null });
  });

  test("a release racing a claimed create sleeps and deletes the VM exactly once", async () => {
    const w = await world(connect);
    await insertWorkItem(w.db, "item-1", NOW);
    const { vm } = (await awake(w)) as { vm: IssueVm };
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    w.driver.aroundNext("create", async (run) => {
      started.resolve();
      await finish.promise;
      return run();
    });
    const sweeping = sweepAll(w);
    await started.promise;
    await release(w, vm.id);
    finish.resolve();
    await sweeping;
    await sweepAll(w);
    await sweepAll(w);
    expect(ops(w)).toEqual(["create", "sleep", "delete"]);
    expect(await vmRows(w)).toMatchObject([
      {
        id: vm.id,
        state: "deleted",
        want: "asleep",
        operation: null,
        releasedAt: expect.any(Number),
      },
    ]);
  });

  test("a release racing a create that misses its deadline reconciles and deletes the VM exactly once", async () => {
    const w = await world(connect);
    await insertWorkItem(w.db, "item-1", NOW);
    const { vm } = (await awake(w)) as { vm: IssueVm };
    const started = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    w.driver.aroundNext("create", async (run) => {
      run();
      started.resolve();
      await released.promise;
      w.clock.t += 16 * 60_000;
      return new Promise(() => undefined);
    });
    const sweeping = sweep(w, { create: 50 });
    await started.promise;
    await release(w, vm.id);
    released.resolve();
    await sweeping;
    expect(await row(w.db)).toMatchObject({
      state: "failed",
      failure: "The VM woke after its create deadline",
    });
    await sweepAll(w);
    await sweepAll(w);
    expect(ops(w)).toEqual(["create", "reconcile", "delete"]);
    expect(w.driver.vms.size).toBe(0);
    expect(await vmRows(w)).toMatchObject([{ id: vm.id, state: "failed" }]);
    expect(await inUse(w)).toBe(0);
  });
});
