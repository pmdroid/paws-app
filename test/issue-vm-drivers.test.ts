import { testVm } from "./vm-providers";
import { fakeBoatAdapter } from "./fake-boat-plugin";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  enrollRunnerSteps,
  liveHostIssueVmsSteps,
  recordRunnerHostStatusSteps,
  recordRunnerSignInsSteps,
  saveVmHostSteps,
  type Db,
  type IssueVm,
} from "../src/db";
import {
  createProviderIssueVmDriver,
  createPreparedIssueVms,
  createHostIssueVmDriver,
  createIssueVmLifecycle,
  createStartQueue,
  issueVmName,
  requestIssueVmAsleepSteps,
  requestIssueVmAwakeSteps,
  type IssueVmDriver,
} from "../src/issue-vm";
import { createFakeBoat, createFakeBootstrap } from "../src/provisioning";
import { issueVmReconciler } from "../src/runner-cli/daemon";
import {
  createFakeIssueVmDiskHelper,
  createFakeIssueVmUnits,
  issueVmDisks,
  type IssueVmHostView,
} from "../src/runner-daemon";
import { handleVmHostRunnerRequest } from "../src/vm-hosts";
import { workspaceTokenHash } from "../src/workspace";
import { describePglite, withoutForeignKeys, type PgliteTestDb } from "./pglite-fixtures";

const NOW = Date.UTC(2026, 10, 10);
const opened: PgliteTestDb[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const handle of opened.splice(0)) await handle.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Provider = "boat" | "host";

const HOST = "01JRRNNER0000000000000000A";
const GUEST = "01JRRNNER0000000000000000B";
const GIB = 1024 ** 3;

type Subject = {
  driver: IssueVmDriver;
  hostRunnerId?: string;
  sizeOf(id: string): unknown;
  stateOf(id: string): string | undefined;
  commands(): string[];
  diskCommands?(): string[];
};

function fakeClock() {
  let now = 1_000_000;
  return { now: () => now, sleep: async (ms: number) => void (now += ms) };
}

function boatSubject(store: Db): Subject {
  const clock = fakeClock();
  const ids = new Map<string, string>();
  const boat = createFakeBoat({ now: clock.now, lookup: (name) => ids.get(name) ?? null });
  const vms = createPreparedIssueVms({
    provider: "boat",
    adapter: fakeBoatAdapter(boat),
    bootstrap: createFakeBootstrap(),
    queue: createStartQueue({ startsPerMinute: 10, clock }),
    readToken: () => "boat_fake-key",
    remember: (name, id) => void ids.set(name, id),
    clock,
  });
  const driver = createProviderIssueVmDriver(testVm("boat"), vms, {
    store,
    getVm: (name) => boat.getVm(name),
    snapshot: () => "paws-issue-vm",
    mintToken: async (id) => `token-${id}`,
  });
  return {
    driver,
    sizeOf: (id) => boat.sandboxes.get(issueVmName(id))?.size,
    stateOf: (id) => boat.sandboxes.get(issueVmName(id))?.state,
    commands: () => boat.calls.flatMap((call) => call.command ?? []),
  };
}

async function hostSubject(store: Db): Promise<Subject> {
  await store.run((q) =>
    q.exec(
      q.orm.insert(q.t.runner).values({
        id: HOST,
        workspaceId: "acme",
        ownerUserId: "ada",
        name: "goldbox",
        status: "active",
        createdAt: 0,
      }),
    ),
  );
  await store.run((q) =>
    recordRunnerHostStatusSteps(q, HOST, { cpuCount: 20, memoryTotalBytes: 121 * 1024 ** 3 }, 1),
  );
  await store.run((q) =>
    saveVmHostSteps(q, {
      runnerId: HOST,
      vmVcpus: 2,
      vmMemoryGb: 4,
      vmDiskGb: 30,
      reserveVcpus: 4,
      reserveMemoryGb: 8,
      slotCap: 3,
      updatedAt: 1,
      updatedBy: "ada",
    }),
  );
  await store.run((q) =>
    q.exec(
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId: "acme",
        userId: "ada",
        role: "member",
        source: "manual",
        active: 1,
        checkedAt: 0,
      }),
    ),
  );
  const units = createFakeIssueVmUnits();
  const disk = createFakeIssueVmDiskHelper({ poolBytes: 400 * GIB, baseBytes: 8 * GIB });
  const enrollDir = mkdtempSync(join(tmpdir(), "paws-issue-vm-enroll-"));
  dirs.push(enrollDir);
  const packages: string[] = [];
  const boot = async () => {
    for (const id of readdirSync(enrollDir)) {
      const [token, names] = readFileSync(join(enrollDir, id), "utf8").split("\n");
      if (names) packages.push(...names.split(" "));
      rmSync(join(enrollDir, id));
      await store.transaction((q) =>
        enrollRunnerSteps(q, {
          tokenHash: workspaceTokenHash(token!),
          runnerId: GUEST,
          name: `paws-vm-${id.toLowerCase()}`,
          runnerTokenHash: "guest",
          now: 1,
        }),
      );
    }
  };
  const daemon = {
    async issueVmHost(running?: string[], _failures?: unknown, disks?: string[]) {
      const request = new Request("https://runner.paws.test/v1/issue-vms?disks=1&resources=1", {
        method: "POST",
        body: JSON.stringify({ running, disks }),
      });
      const response = await handleVmHostRunnerRequest(request, HOST, store);
      return (await response!.json()) as IssueVmHostView;
    },
  };
  let clock = 0;
  const reconcile = issueVmReconciler(
    daemon,
    units.units,
    () => (clock += 30_000),
    enrollDir,
    issueVmDisks(disk.helper),
  );
  const tick = async () => {
    await reconcile();
    await boot();
  };
  const unitOf = (id: string) => [...units.active].find((unit) => unit.includes(`@${id}-`));
  return {
    driver: createHostIssueVmDriver({ store, wait: () => tick() }),
    hostRunnerId: HOST,
    sizeOf: (id) => {
      const [, , vcpus, memoryGb] = unitOf(id)?.split("@")[1]?.split(/[-.]/) ?? [];
      return { vcpus: Number(vcpus), memoryGb: Number(memoryGb) };
    },
    stateOf: (id) =>
      unitOf(id) !== undefined ? "running" : disk.volumes.has(id) ? "stopped" : undefined,
    commands: () => packages,
    diskCommands: () => disk.calls,
  };
}

const SUBJECTS: Record<
  Provider,
  {
    make: (store: Db) => Subject | Promise<Subject>;
    size: object;
    runner: (name: string) => string | null;
    price: number | null;
  }
> = {
  boat: {
    make: boatSubject,
    size: { cpu: 4, memoryGb: 8 },
    runner: (name) => `runner-${name}`,
    price: 0.036,
  },
  host: {
    make: hostSubject,
    size: { vcpus: 4, memoryGb: 8 },
    runner: () => GUEST,
    price: null,
  },
};

async function open(connect: () => Promise<PgliteTestDb>) {
  const handle = await connect();
  opened.push(handle);
  await withoutForeignKeys(handle.db);
  return handle.db;
}

async function signedOut(db: Db, runnerId: string, at: number) {
  await db.run((q) =>
    q.exec(
      q.orm
        .insert(q.t.runner)
        .values({
          id: runnerId,
          workspaceId: "acme",
          ownerUserId: "ada",
          name: runnerId,
          status: "active",
          createdAt: 0,
        })
        .onConflictDoNothing(),
    ),
  );
  await db.run((q) => recordRunnerSignInsSteps(q, runnerId, [], at));
}

async function row(db: Db): Promise<IssueVm> {
  const [found] = await db.run((q) => q.all(q.orm.select().from(q.t.issueVm)));
  return found as IssueVm;
}

const call = { generation: 0, signal: new AbortController().signal };

describePglite((connect) => {
  test("a wake request during host sleep keeps both operations in order", async () => {
    const db = await open(connect);
    const subject = await hostSubject(db);
    const awake = () =>
      db.transaction((q) =>
        requestIssueVmAwakeSteps(q, {
          workspaceId: "acme",
          itemId: "item-1",
          memberUserId: "ada",
          provider: "host",
          hostRunnerId: HOST,
          spec: { vcpus: 4, memoryGb: 8, diskGb: null, packages: [] },
          now: NOW,
        }),
      );
    const observed: string[] = [];
    const driver: IssueVmDriver = {
      ...subject.driver,
      async sleep(id, request) {
        await awake();
        const [view] = await db.run((q) => liveHostIssueVmsSteps(q, HOST));
        if (view?.want !== "asleep") throw new Error("The host skipped pending sleep");
        await subject.driver.sleep(id, request);
        observed.push("slept");
      },
      async wake(id, request) {
        observed.push((await row(db)).state);
        await subject.driver.wake(id, request);
        observed.push("woke");
      },
    };
    const lifecycle = createIssueVmLifecycle(db, { drivers: { host: driver } });
    await awake();
    await lifecycle.sweep();
    const created = await row(db);
    await signedOut(db, GUEST, Date.now());
    await db.transaction((q) =>
      requestIssueVmAsleepSteps(q, { itemId: "item-1", now: Date.now() }),
    );
    await lifecycle.sweep();
    expect(observed).toEqual(["slept", "asleep", "woke"]);
    expect(await row(db)).toMatchObject({
      id: created.id,
      state: "awake",
      want: "awake",
      runnerId: GUEST,
      operation: null,
      failure: null,
    });
    expect(subject.stateOf(created.id)).toBe("running");
  });

  for (const provider of ["boat", "host"] as const) {
    test(`the ${provider} driver creates, sleeps, wakes, reconciles and deletes its VM`, async () => {
      const db = await open(connect);
      const subject = await SUBJECTS[provider].make(db);
      let t = NOW;
      const lifecycle = createIssueVmLifecycle(db, {
        drivers: { [provider]: subject.driver },
        now: () => (t += 1),
      });
      const want = (awake: boolean) =>
        db.transaction(function* (q) {
          if (!awake) return yield* requestIssueVmAsleepSteps(q, { itemId: "item-1", now: t });
          return yield* requestIssueVmAwakeSteps(q, {
            workspaceId: "acme",
            itemId: "item-1",
            memberUserId: "ada",
            provider,
            hostRunnerId: subject.hostRunnerId ?? null,
            spec: { vcpus: 4, memoryGb: 8, diskGb: null, packages: ["libc6-dev", "binutils"] },
            now: t,
          });
        });

      expect(await want(true)).toMatchObject({ ok: true, vm: { state: "creating" } });
      await lifecycle.sweep();
      const created = await row(db);
      const name = issueVmName(created.id);
      const runnerId = SUBJECTS[provider].runner(name);
      expect(created).toMatchObject({ state: "awake", runnerId, failure: null });
      expect(subject.sizeOf(created.id)).toMatchObject(SUBJECTS[provider].size);
      if (provider === "host") expect(subject.commands()).toEqual(["libc6-dev", "binutils"]);
      else
        expect(subject.commands().join("\n")).toContain(
          "{ sudo env DEBIAN_FRONTEND=noninteractive dpkg --force-confdef --force-confold --configure -a || true; } && sudo apt-get update && " +
            "sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold -- libc6-dev binutils",
        );
      expect(await subject.driver.reconcile(created.id, call)).toBe("awake");

      const running = subject.stateOf(created.id);
      await want(false);
      await lifecycle.sweep();
      expect(await row(db)).toMatchObject({ state: "awake", want: "asleep", operation: null });
      expect(subject.stateOf(created.id)).toBe(running);
      await signedOut(db, runnerId!, t);
      await lifecycle.sweep();
      expect(await row(db)).toMatchObject({ state: "asleep", failure: null });
      expect(subject.commands().join("\n")).not.toContain("sleep-check");
      expect(subject.stateOf(created.id)).not.toBe("running");
      expect(await subject.driver.reconcile(created.id, call)).toBe("asleep");

      await want(true);
      await lifecycle.sweep();
      expect(await row(db)).toMatchObject({ state: "awake", failure: null });
      expect(await subject.driver.reconcile(created.id, call)).toBe("awake");

      const spells = await db.run((q) =>
        q.all(q.orm.select().from(q.t.issueVmAwake).orderBy(q.t.issueVmAwake.startedAt)),
      );
      const price = SUBJECTS[provider].price;
      expect(spells.map((spell) => [spell.hourlyUsd, spell.endedAt === null])).toEqual([
        [price, false],
        [price, true],
      ]);

      await subject.driver.delete(created.id, call);
      expect(subject.stateOf(created.id)).toBeUndefined();
      expect(await subject.driver.reconcile(created.id, call)).toBe("missing");
    });
  }

  test.each([
    ["host", 40, 40],
    ["host", 20, 20],
    ["host", null, 30],
  ] as const)(
    "the %s driver provisions disk_gb %s as %i GB",
    async (provider, requested, diskGb) => {
      const db = await open(connect);
      const subject = await SUBJECTS[provider].make(db);
      const lifecycle = createIssueVmLifecycle(db, {
        drivers: { [provider]: subject.driver },
        now: () => NOW,
      });
      await db.transaction((q) =>
        requestIssueVmAwakeSteps(q, {
          workspaceId: "acme",
          itemId: "item-1",
          memberUserId: "ada",
          provider,
          hostRunnerId: subject.hostRunnerId ?? null,
          spec: { vcpus: 4, memoryGb: 8, diskGb: requested, packages: [] },
          now: NOW,
        }),
      );
      await lifecycle.sweep();
      const vm = await row(db);
      expect(vm.state).toBe("awake");
      if (provider === "host") {
        expect(subject.diskCommands?.()).toContain(`create-${vm.id}-${diskGb}-8`);
      } else {
        expect(subject.sizeOf(vm.id)).toEqual({ cpu: 4, memoryGb: 8, diskGb });
        expect(vm.provisionedSize).toEqual({ vcpus: 4, memoryGb: 8, diskGb });
        const [interval] = await db.run((q) => q.all(q.orm.select().from(q.t.issueVmAwake)));
        expect(interval?.hourlyUsd).toBeCloseTo(0.034 + diskGb * 0.00011, 12);
      }
    },
  );
});
