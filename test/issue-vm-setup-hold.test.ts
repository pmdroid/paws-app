import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { normalizeFailure } from "../src/core";
import { listItemHolds, listStartupPausesSteps, type Db, type IssueVm, type Q } from "../src/db";
import {
  createIssueVmDrivers,
  createIssueVmSweep,
  issueVmPlacementSteps,
  issueVmSetupFailure,
  retryIssueVmSetupSteps,
  type IssueVmDrivers,
} from "../src/issue-vm";
import {
  createFakeBoat,
  createFakeBootstrap,
  createFakeExeDev,
  createFakeInstaBox,
  type ExeDevBootstrap,
  type FakeBootstrap,
} from "../src/provisioning";
import { workspaceDispatchPg } from "./fake-workspace";
import { insertWorkItem, seed, withoutForeignKeys } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { seedSettings } from "./saved-settings";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

type Provider = "boat" | "instabox" | "exe-dev";
const PROVIDERS: Provider[] = ["boat", "instabox", "exe-dev"];
const TAIL = "E: Unable to locate package libfoo-dev";

async function world(items: string[]) {
  const { db, close } = await tempStore();
  closers.push(close);
  await withoutForeignKeys(db);
  for (const id of items) await insertWorkItem(db, id);
  await seedSettings(db, "[issue_vm]\nper_member = 10\nworkspace_max = 10\n");
  await seed(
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
    (q) =>
      q.orm.insert(q.t.workItemRepository).values(
        items.map((itemId) => ({
          itemId,
          owner: "acme",
          repo: "web",
          remoteUrl: "https://github.com/acme/web.git",
        })),
      ),
  );
  return db;
}

function harness(db: Db, provider: Provider) {
  let bootstrap: FakeBootstrap = createFakeBootstrap({ installLogTail: TAIL });
  const options = {
    exeDev: createFakeExeDev(),
    boat: createFakeBoat(),
    instaBox: createFakeInstaBox(),
    readToken: () => "fake-key",
    bootstrap: async (): Promise<ExeDevBootstrap> => bootstrap,
    clock: { now: Date.now, sleep: async () => undefined },
  };
  const drivers: IssueVmDrivers = {
    [provider]: createIssueVmDrivers(db, undefined, options)[provider]!,
  };
  let now = Date.now();
  let cpus = 2;
  let sweep = createIssueVmSweep(db, { drivers, now: () => now });
  const creates = () =>
    provider === "boat"
      ? options.boat.calls.filter((call) => call.operation === "createVm").length
      : provider === "instabox"
        ? options.instaBox.calls.filter((call) => call.operation === "createVm").length
        : options.exeDev.calls.filter((call) => call.operation === "createVm").length;
  const tick = () =>
    workspaceDispatchPg(db, {
      now,
      issueVm: (q: Q, itemId: string) =>
        issueVmPlacementSteps(q, {
          workspaceId: "ws",
          memberUserId: "owner",
          itemId,
          repository: {
            name: "acme/web",
            read: () => ({ resources: { cpus, memory_gb: 2 * cpus }, packages: [] }),
          },
          providers: [provider],
          now,
        }),
    });
  return {
    creates,
    failInstalls() {
      bootstrap = createFakeBootstrap({ installLogTail: TAIL });
      bootstrap.scriptInstallStatus("failed", 100);
    },
    failTransiently() {
      bootstrap = createFakeBootstrap();
      bootstrap.fail("startInstall", "connection reset by peer", 100);
    },
    installWorks() {
      bootstrap = createFakeBootstrap();
    },
    resize(next: number) {
      cpus = next;
    },
    advance(ms: number) {
      now += ms;
    },
    peek(itemId: string) {
      return db.transaction((q) =>
        issueVmPlacementSteps(q, {
          workspaceId: "ws",
          memberUserId: "owner",
          itemId,
          repository: {
            name: "acme/web",
            read: () => ({ resources: { cpus, memory_gb: 2 * cpus }, packages: [] }),
          },
          providers: [provider],
          now,
          create: false,
        }),
      );
    },
    async pass() {
      await tick();
      await sweep();
    },
    restart() {
      sweep = createIssueVmSweep(db, { drivers, now: () => now });
    },
  };
}

const vms = (db: Db) =>
  db.run((q) => q.all(q.orm.select().from(q.t.issueVm).orderBy(q.t.issueVm.id))) as Promise<
    IssueVm[]
  >;
const setupHolds = (db: Db) =>
  db.run((q) =>
    q.all(q.orm.select().from(q.t.issueVmSetupHold).orderBy(q.t.issueVmSetupHold.itemId)),
  );
const pauses = (db: Db) => db.run((q) => listStartupPausesSteps(q));

test.each(PROVIDERS)(
  "%s: a failing runner install creates one VM for an issue, holds it across sweeps and a restart, and a retry starts once",
  async (provider) => {
    const db = await world(["PAS-1"]);
    const subject = harness(db, provider);
    subject.failInstalls();
    for (let pass = 0; pass < 5; pass += 1) await subject.pass();
    expect(subject.creates()).toBe(1);
    const [hold, ...others] = await setupHolds(db);
    expect(others).toEqual([]);
    const saved = { ...hold! };
    expect(hold).toMatchObject({
      itemId: "PAS-1",
      provider,
      stage: "install",
      attempts: 1,
      heldAt: expect.any(Number),
    });
    expect(hold!.failure).toContain("runner install");
    expect((await vms(db))[0]?.failure).toBe(hold!.failure);
    expect(await listItemHolds(db)).toEqual([
      {
        itemId: "PAS-1",
        reason: "slot",
        blockers: [expect.stringContaining("Paused: the runner install failed on 1 issue VM (")],
      },
    ]);

    subject.restart();
    for (let pass = 0; pass < 3; pass += 1) await subject.pass();
    expect(subject.creates()).toBe(1);
    expect(await setupHolds(db)).toEqual([saved]);

    await db.run((q) => retryIssueVmSetupSteps(q, "PAS-1"));
    await subject.pass();
    await subject.pass();
    expect(subject.creates()).toBe(2);
    expect((await setupHolds(db))[0]).toMatchObject({ attempts: 3, heldAt: expect.any(Number) });

    await db.run((q) => retryIssueVmSetupSteps(q, "PAS-1"));
    subject.installWorks();
    await subject.pass();
    await subject.pass();
    expect(subject.creates()).toBe(3);
    expect(await setupHolds(db)).toEqual([]);
    expect((await vms(db)).map((vm) => vm.state).sort()).toEqual(["awake", "failed", "failed"]);
  },
);

test.each(PROVIDERS)(
  "%s: three issues with the same install failure make three VMs and one repository pause; a probe that comes up lifts it",
  async (provider) => {
    const db = await world(["PAS-1", "PAS-2", "PAS-3", "PAS-4"]);
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ state: "completed" }).where(eqId(q, "PAS-4")),
    );
    const subject = harness(db, provider);
    subject.failInstalls();
    await subject.pass();
    await subject.pass();
    expect(subject.creates()).toBe(3);
    const [pause, ...more] = await pauses(db);
    expect(more).toEqual([]);
    expect(pause).toMatchObject({
      repository: "acme/web",
      line: expect.stringContaining("runner install"),
    });

    subject.restart();
    for (let pass = 0; pass < 3; pass += 1) await subject.pass();
    expect(subject.creates()).toBe(3);
    expect((await setupHolds(db)).map((hold) => hold.heldAt !== null)).toEqual([true, true, true]);

    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ state: "queued" }).where(eqId(q, "PAS-4")),
    );
    await subject.pass();
    expect(subject.creates()).toBe(3);
    expect(await subject.peek("PAS-4")).toEqual({ wait: pause!.line! });
    subject.installWorks();
    subject.advance(31 * 60_000);
    await subject.pass();
    await subject.pass();
    expect(subject.creates()).toBe(4);
    expect(await pauses(db)).toEqual([]);
  },
);

const eqId = (q: Q, id: string) => eq(q.t.workItem.id, id);

test.each(PROVIDERS)(
  "%s: a provider error retries with a delay and holds after three VMs",
  async (provider) => {
    const db = await world(["PAS-1"]);
    const subject = harness(db, provider);
    subject.failTransiently();
    await subject.pass();
    await subject.pass();
    expect(subject.creates()).toBe(1);
    expect((await setupHolds(db))[0]).toMatchObject({ stage: "provider", heldAt: null });
    for (let pass = 0; pass < 6; pass += 1) {
      subject.advance(5 * 60_000);
      await subject.pass();
    }
    expect(subject.creates()).toBe(3);
    expect((await setupHolds(db))[0]).toMatchObject({ attempts: 3, heldAt: expect.any(Number) });
  },
);

test.each(PROVIDERS)("%s: a new VM size for the repository ends the hold", async (provider) => {
  const db = await world(["PAS-1"]);
  const subject = harness(db, provider);
  subject.failInstalls();
  await subject.pass();
  await subject.pass();
  expect(subject.creates()).toBe(1);
  subject.resize(4);
  subject.installWorks();
  await subject.pass();
  await subject.pass();
  expect(subject.creates()).toBe(2);
  expect(await setupHolds(db)).toEqual([]);
});

test("install failures are grouped by stage; a network error in the log is not deterministic", () => {
  expect(issueVmSetupFailure(`The runner install on paws-01kc0000 failed: ${TAIL}`)).toEqual({
    stage: "install",
    deterministic: true,
  });
  expect(issueVmSetupFailure("paws-iv-01kc: runner install failed")).toEqual({
    stage: "install",
    deterministic: true,
  });
  expect(
    issueVmSetupFailure("The runner install on paws-x failed: curl: (6) Could not resolve host"),
  ).toEqual({ stage: "install", deterministic: false });
  expect(issueVmSetupFailure("Installing issue VM packages failed: E: nope")).toEqual({
    stage: "packages",
    deterministic: true,
  });
  expect(issueVmSetupFailure("fake boat createVm: quota exceeded")).toEqual({
    stage: "provider",
    deterministic: false,
  });
});

test("lowercase ULIDs in VM names normalize alike; different errors stay distinct", () => {
  const one = normalizeFailure(
    `The runner install on paws-01kc7z8d9q2w3e4r5t6y7v8x9a failed: ${TAIL}`,
  );
  const two = normalizeFailure(
    `The runner install on paws-01kc9x8c7v6b5n4m3k2j1h0g9f failed: ${TAIL}`,
  );
  expect(one).toBe(two);
  expect(one).toBe(
    `The runner install on paws-<id> failed: E: Unable to locate package libfoo-dev`,
  );
  expect(normalizeFailure(`paws-iv-01kc9x8c7v6b5n4m3k2j1h0g9f: runner install failed`)).toBe(
    "paws-iv-<id>: runner install failed",
  );
  expect(two).not.toBe(
    normalizeFailure("The runner install on paws-01kc9x8c7v6b5n4m3k2j1h0g9f failed: E: disk full"),
  );
});
