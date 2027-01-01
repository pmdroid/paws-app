import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { noteRunnerSeenSteps, setIssueVmProviderIdSteps, type Db } from "../src/db";
import { createFakeIssueVmDriver, createIssueVmSweep } from "../src/issue-vm";
import { describePglite } from "./pglite-fixtures";
import { enrollingVmDriver } from "./proofs/fixtures/enrolling-vm";
import { runSteps } from "./real/steps";
import { vmLife } from "./real/vm-life";
import { boatVm, fakeBoatAccount } from "./real-boat-world";
import { workspaceWithRunners } from "./runner-slot-fixture";

type World = ReturnType<typeof fakeBoatAccount>;

/* Why: Paws' real VM code moves the VM, and the pretend Boat shows what its driver did. */
async function run(store: Db, change: (world: World) => void = () => {}) {
  const { userId, workspace } = await workspaceWithRunners(store);
  const world = fakeBoatAccount([], { account: SETUP.account });
  const machines = new Set<string>();
  const inner = createFakeIssueVmDriver();
  const enrolling = enrollingVmDriver(store, inner, { workspaceId: workspace.id, userId });
  const id = "bx_real";
  // Why: A real runner says that it holds no sign-ins, and only then Paws lets its VM sleep.
  const seen = () =>
    store.transaction(function* (q) {
      const now = Date.now();
      yield* noteRunnerSeenSteps(q, enrolling.runnerId, now);
      const { runner } = q.t;
      yield* q.exec(
        q.orm
          .update(runner)
          .set({ signInsLeft: [], signInsAt: now })
          .where(eq(runner.id, enrolling.runnerId)),
      );
    });
  const state = (next: string) => {
    const vm = world.held.get(id);
    if (vm) world.held.set(id, { ...vm, state: next });
  };
  const boat = {
    ...enrolling.driver,
    async create(...args: Parameters<typeof inner.create>) {
      const [vmId] = args;
      world.held.set(id, { ...boatVm("real", 0) });
      await store.run((q) =>
        setIssueVmProviderIdSteps(q, { id: vmId, providerVmId: id, now: Date.now() }),
      );
      await enrolling.driver.create(...args);
      await seen();
      machines.add(`paws-iv-${vmId.toLowerCase()}`);
      change(world);
    },
    async sleep(...args: Parameters<typeof inner.sleep>) {
      await inner.sleep(...args);
      state("archived");
    },
    async wake(...args: Parameters<typeof inner.wake>) {
      await inner.wake(...args);
      state("ready");
      await seen();
    },
    async delete(...args: Parameters<typeof inner.delete>) {
      await inner.delete(...args);
      world.held.delete(id);
      machines.clear();
    },
  };
  const sweep = createIssueVmSweep(store, { drivers: { boat } });
  const said: string[] = [];
  const steps = runSteps((line) => said.push(line));
  let waits = 0;
  const work = vmLife({
    ...{ store, workspaceId: workspace.id, userId, boat: world.boat, steps },
    say: (line) => said.push(line),
    network: {
      machines: async () => [...machines],
      remove: async (machine) => void machines.delete(machine),
    },
    async wait() {
      if (++waits > 200) throw new Error("The run waits for something that never comes.");
      await sweep();
    },
  });
  return { work, world, machines, steps: steps.steps, said, calls: inner.calls };
}

const SETUP = { account: "user_test" };

describePglite((open) => {
  test("a VM's whole life passes, and Boat has no VM left", async () => {
    const { db, close } = await open();
    try {
      const { work, world, steps, calls } = await run(db);
      await work;
      expect(steps.map(({ name, ok }) => [name, ok])).toEqual([
        ["Paws made one VM and its runner answers", true],
        ["Boat shows it closed to the internet", true],
        ["A file is on its disk", true],
        ["Paws put it to sleep", true],
        ["It woke up as the same VM and runner, with the file", true],
        ["Paws deleted it, at Boat and in the network", true],
      ]);
      expect(calls.filter(({ op }) => op === "create")).toHaveLength(1);
      expect(world.held.size).toBe(0);
    } finally {
      await close();
    }
  });

  test("a VM that is open to the internet fails the run, and the run deletes it", async () => {
    const { db, close } = await open();
    try {
      const { work, world, machines, steps, said } = await run(
        db,
        (boat) => void boat.open.add("bx_real"),
      );
      await expect(work).rejects.toThrow("The VM takes connections from the internet.");
      expect(steps.at(-1)).toMatchObject({ ok: false });
      expect(said.at(-1)).toBe("Deleted bx_real.");
      expect(world.held.size).toBe(0);
      expect(machines.size).toBe(0);
    } finally {
      await close();
    }
  });

  test("a disk that lost its file fails the run", async () => {
    const { db, close } = await open();
    try {
      const { work, world } = await run(db, ({ disk }) => {
        disk.set = () => disk;
      });
      await expect(work).rejects.toThrow("The file is gone from the VM's disk.");
      expect(world.held.size).toBe(0);
    } finally {
      await close();
    }
  });

  test("a key of another account asks Paws for no VM", async () => {
    SETUP.account = "user_other";
    const { db, close } = await open();
    try {
      const { work, calls } = await run(db);
      await expect(work).rejects.toThrow("Nothing was changed.");
      expect(calls).toEqual([]);
    } finally {
      SETUP.account = "user_test";
      await close();
    }
  });
});
