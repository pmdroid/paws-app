import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { noteRunnerSeenSteps, setIssueVmProviderIdSteps, type Db } from "../src/db";
import { createFakeIssueVmDriver, createIssueVmSweep } from "../src/issue-vm";
import { EXE_DEV_ENDPOINT } from "../packages/plugin-exe-dev/src/client";
import { createFakeExeDevApi } from "./fake-exe-dev-api";
import { describePglite } from "./pglite-fixtures";
import { enrollingVmDriver } from "./proofs/fixtures/enrolling-vm";
import { EXE_DEV_TAG, exeDevAccount } from "./real/exe-dev";
import { runSteps } from "./real/steps";
import { vmLife } from "./real/vm-life";
import { boatVm, fakeBoatAccount } from "./real-boat-world";
import { workspaceWithRunners } from "./runner-slot-fixture";

/* Why: The same life at each provider, whose pretend service answers in its own words. */
const worlds = {
  boat(keyOf = "user_test") {
    const { account, held, disk, open } = fakeBoatAccount([], { account: keyOf });
    const id = "bx_real";
    const become = (state: string) => void held.set(id, { ...boatVm("real", 0), state });
    return {
      ...{ account, left: held, disk, idOf: () => id },
      create: () => become("ready"),
      sleep: () => become("archived"),
      wake: () => become("ready"),
      remove: () => void held.delete(id),
      open: () => void open.add(id),
    };
  },
  "exe-dev"(keyOf = "paws@example.test") {
    const api = createFakeExeDevApi();
    api.account = keyOf;
    api.tags = [EXE_DEV_TAG];
    const settings = {
      ...{ PAWS_REAL_VM_PROVIDER: "exe-dev" as const, PAWS_REAL_EXE_DEV_KEY: "key" },
      PAWS_REAL_EXE_DEV_ACCOUNT: "paws@example.test",
    };
    const ask = (command: string) => api.fetch(EXE_DEV_ENDPOINT, { method: "POST", body: command });
    return {
      ...{
        account: exeDevAccount(settings, api.fetch),
        left: api.vms,
        disk: api.disk,
        listed: api.listed,
      },
      idOf: (vmId: string) => `paws-iv-${vmId.toLowerCase()}`,
      create: (id: string) => ask(`new --name=${id}`),
      sleep: (id: string) => ask(`pause ${id}`),
      wake: (id: string) => ask(`resume ${id}`),
      remove: (id: string) => ask(`rm ${id}`),
      open: () => void (api.share = { status: "public" }),
    };
  },
};
type World = ReturnType<(typeof worlds)[keyof typeof worlds]>;

/* Why: Paws' real VM code moves the VM, and the pretend provider shows what its driver did. */
async function run(store: Db, world: World, change: () => void = () => {}) {
  const { userId, workspace } = await workspaceWithRunners(store);
  const machines = new Set<string>();
  const inner = createFakeIssueVmDriver();
  const enrolling = enrollingVmDriver(store, inner, { workspaceId: workspace.id, userId });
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
  const driver = {
    ...enrolling.driver,
    async create(...args: Parameters<typeof inner.create>) {
      const [vmId] = args;
      const id = world.idOf(vmId);
      await world.create(id);
      await store.run((q) =>
        setIssueVmProviderIdSteps(q, { id: vmId, providerVmId: id, now: Date.now() }),
      );
      await enrolling.driver.create(...args);
      await seen();
      machines.add(`paws-iv-${vmId.toLowerCase()}`);
      change();
    },
    async sleep(...args: Parameters<typeof inner.sleep>) {
      await inner.sleep(...args);
      await world.sleep(world.idOf(args[0]));
    },
    async wake(...args: Parameters<typeof inner.wake>) {
      await inner.wake(...args);
      await world.wake(world.idOf(args[0]));
      await seen();
    },
    async delete(...args: Parameters<typeof inner.delete>) {
      await inner.delete(...args);
      await world.remove(world.idOf(args[0]));
      machines.clear();
    },
  };
  const sweep = createIssueVmSweep(store, { drivers: { [world.account.plugin.name]: driver } });
  const said: string[] = [];
  const steps = runSteps((line) => said.push(line));
  let waits = 0;
  const work = vmLife({
    ...{ store, workspaceId: workspace.id, userId, account: world.account, steps },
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
  return { work, machines, steps: steps.steps, said, calls: inner.calls };
}

describePglite((open) => {
  const withStore = async (work: (db: Db) => Promise<void>) => {
    const { db, close } = await open();
    try {
      await work(db);
    } finally {
      await close();
    }
  };

  describe.each([
    ["Boat", worlds.boat],
    ["exe.dev", worlds["exe-dev"]],
  ])("at %s", (title, newWorld: (keyOf?: string) => World) => {
    test("a VM's whole life passes, and no VM is left", () =>
      withStore(async (db) => {
        const world = newWorld();
        const { work, steps, calls } = await run(db, world);
        await work;
        expect(steps.map(({ name, ok }) => [name, ok])).toEqual([
          ["Paws made one VM and its runner answers", true],
          [`${title} shows it closed to the internet`, true],
          ["A file is on its disk", true],
          ["Paws put it to sleep", true],
          ["It woke up as the same VM and runner, with the file", true],
          [`Paws deleted it, at ${title} and in the network`, true],
        ]);
        expect(calls.filter(({ op }) => op === "create")).toHaveLength(1);
        expect(world.left.size).toBe(0);
      }));

    test("a VM that is open to the internet fails the run, and the run deletes it", () =>
      withStore(async (db) => {
        const world = newWorld();
        const { work, machines, steps, said } = await run(db, world, world.open);
        await expect(work).rejects.toThrow("The VM takes connections from the internet.");
        expect(steps.at(-1)).toMatchObject({ ok: false });
        expect(said.at(-1)).toMatch(/^Deleted (bx_real|paws-iv-.+)\.$/);
        expect(world.left.size).toBe(0);
        expect(machines.size).toBe(0);
      }));

    test("a disk that lost its file fails the run", () =>
      withStore(async (db) => {
        const world = newWorld();
        const { disk } = world;
        const { work } = await run(db, world, () => void (disk.set = () => disk));
        await expect(work).rejects.toThrow("The file is gone from the VM's disk.");
        expect(world.left.size).toBe(0);
      }));

    test("a key of another account asks Paws for no VM", () =>
      withStore(async (db) => {
        const { work, calls } = await run(db, newWorld("other@example.test"));
        await expect(work).rejects.toThrow("Nothing was changed.");
        expect(calls).toEqual([]);
      }));
  });

  test("an exe.dev key without the test tag fails the run, and the run deletes its VM", () =>
    withStore(async (db) => {
      const world = worlds["exe-dev"]();
      const { work } = await run(db, world, () => {
        for (const name of world.left.keys()) world.listed.set(name, { tags: [] });
      });
      await expect(work).rejects.toThrow("no clean-up would delete it");
      expect(world.left.size).toBe(0);
    }));
});
