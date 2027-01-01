import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { writeInfraCostDay } from "../src/infra-costs/ledger";
import { pgSchema, insertQueuedItem, saveIssueVmSpendSettingsSteps, type Db } from "../src/db";
import {
  finishIssueVmAllocation,
  recordIssueVmAllocation,
  reserveIssueVmAllocation,
} from "../src/issue-vm/vm-allocation";
import type { HetznerSetupDeps } from "../packages/plugin-hetzner/src/setup";
import { issueVmSpendSteps } from "../src/issue-vm/spend";
import { CURRENT_RUNNER_RELEASE, seed, withoutForeignKeys } from "./pglite-fixtures";
import { hasOpenHetznerAllocationSteps, openHetznerUiSetup } from "./hetzner-setup";
import { tempStore } from "./pglite";
import type { IssueVmState } from "../src/core";

const HOUR = 3_600_000;
const DEC = Date.UTC(2026, 11, 1);
const identity = { serverId: "42", primaryIpv4Id: "51", primaryIpv6Id: "52" };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});

async function fixture(workspaceId = "synthetic") {
  const { db, close } = await tempStore();
  cleanups.push(() => close());
  await withoutForeignKeys(db);
  const create = (id: string, now = DEC) =>
    seed(db, (q) =>
      q.orm.insert(q.t.issueVm).values({
        id,
        workspaceId,
        itemId: `item-${id}`,
        memberUserId: "owner",
        provider: "hetzner",
        state: "creating",
        operation: "create",
        generation: 1,
        want: "awake",
        deadlineAt: now + 15 * 60_000,
        createdAt: now,
        stateAt: now,
      }),
    );
  const set = (
    id: string,
    changes: Partial<{
      state: IssueVmState;
      generation: number;
      deadlineAt: number | null;
      operation: string | null;
    }>,
  ) => db.run((q) => q.exec(q.orm.update(q.t.issueVm).set(changes).where(eq(q.t.issueVm.id, id))));
  const deleting = (id: string, now: number, generation = 2) =>
    set(id, { state: "deleting", generation, deadlineAt: now + 60_000, operation: null });
  return { db, create, set, deleting, spend: (at: number) => spend(db, workspaceId, at) };
}

const spend = async (db: Db, workspaceId: string, at: number) =>
  (await db.run((q) => issueVmSpendSteps(q, { workspaceId, at }))).spentUsd;

const reserve = (
  db: Db,
  vmId: string,
  overrides: Partial<Parameters<typeof reserveIssueVmAllocation>[1]> = {},
) =>
  reserveIssueVmAllocation(db, {
    vmId,
    provider: "hetzner",
    generation: 1,
    now: DEC,
    installationId: "canary",
    serverType: "cx23",
    location: "fsn1",
    rate: 15_000,
    ...overrides,
  });

test("rejects a missing price and stale claims", async () => {
  const { db, create } = await fixture();
  await create("vm");
  for (const rate of [0, -1, 0.5, Number.NaN])
    expect(await reserve(db, "vm", { rate })).toEqual({ ok: false, reason: "invalid_quote" });
  expect(await reserve(db, "vm", { generation: 2 })).toEqual({ ok: false, reason: "stale_claim" });
  expect(await db.run(hasOpenHetznerAllocationSteps)).toBe(false);
});

test("one canary wins contention, and a duplicate claim never authorizes a new create", async () => {
  const { db, create, spend: spent } = await fixture();
  await create("one");
  await create("two");
  const outcomes = await Promise.all([reserve(db, "one"), reserve(db, "two")]);
  expect(outcomes.filter((result) => result.ok)).toHaveLength(1);
  expect(outcomes).toContainEqual({ ok: false, reason: "capacity" });
  const winner = outcomes[0]?.ok ? "one" : "two";
  expect(await reserve(db, winner)).toEqual({ ok: false, reason: "already_reserved" });
  expect(await spent(DEC)).toBe(0.015);
});

test("the next rounded server plus IPv4 hour must fit under the monthly limit", async () => {
  const { db, create, spend: spent } = await fixture();
  const limit = (monthlyLimitUsd: number) =>
    db.run((q) =>
      saveIssueVmSpendSettingsSteps(q, {
        workspaceId: "synthetic",
        defaultLimitUsd: monthlyLimitUsd,
        changes: { monthlyLimitUsd },
        updatedBy: "owner",
        now: DEC,
      }),
    );
  await create("vm");
  await create("other");
  await limit(0.014);
  expect(await reserve(db, "vm")).toEqual({ ok: false, reason: "monthly_limit" });
  await limit(0.015);
  expect(await reserve(db, "vm")).toEqual({ ok: true });
  expect(await reserve(db, "other", { installationId: "also-configured" })).toEqual({
    ok: false,
    reason: "monthly_limit",
  });
  expect(await reserve(db, "other", { installationId: "later", now: DEC - 1 })).toEqual({
    ok: false,
    reason: "monthly_limit",
  });
  expect(await spent(DEC)).toBe(0.015);
});

test("the next server hour must fit under the limit of the member it is for", async () => {
  const { db, create } = await fixture();
  const limit = (memberMonthlyLimitUsd: number) =>
    db.run((q) =>
      saveIssueVmSpendSettingsSteps(q, {
        workspaceId: "synthetic",
        defaultLimitUsd: 50,
        changes: { memberMonthlyLimitUsd },
        updatedBy: "owner",
        now: DEC,
      }),
    );
  await create("vm");
  await create("other");
  await limit(0.014);
  expect(await reserve(db, "vm")).toEqual({ ok: false, reason: "member_monthly_limit" });
  await limit(0.015);
  expect(await reserve(db, "vm")).toEqual({ ok: true });
  expect(await reserve(db, "other", { installationId: "also-configured" })).toEqual({
    ok: false,
    reason: "member_monthly_limit",
  });
});

test("un-enrolled, stopped, and deleting VMs accrue at the persisted rate until exact cleanup", async () => {
  const { db, create, set, deleting, spend: spent } = await fixture();
  await create("vm");
  expect(await reserve(db, "vm")).toEqual({ ok: true });
  await insertQueuedItem(db, { id: "item-vm", now: DEC });
  const ledger = async () => {
    await writeInfraCostDay(db, DEC);
    return db.orm.select().from(pgSchema.infraCost);
  };
  expect(await ledger()).toEqual([]);
  const record = (generation: number) =>
    recordIssueVmAllocation(db, {
      provider: "hetzner",
      vmId: "vm",
      generation,
      now: DEC + 1,
      identity,
    });
  expect(await record(0)).toBe(false);
  expect(await record(1)).toBe(true);
  expect(await spent(DEC + 1)).toBe(0.015);
  expect(await ledger()).toMatchObject([{ amountMicros: 360_000n }]);
  await seed(db, (q) =>
    q.orm.insert(q.t.issueVmAwake).values([
      { id: "start", issueVmId: "vm", startedAt: DEC + 1, endedAt: DEC + 60_000, hourlyUsd: 99 },
      {
        id: "wake",
        issueVmId: "vm",
        startedAt: DEC + HOUR,
        endedAt: DEC + 2 * HOUR,
        hourlyUsd: 99,
      },
    ]),
  );
  await set("vm", { state: "asleep", operation: null, generation: 2, deadlineAt: null });
  expect(await spent(DEC + HOUR + 1)).toBe(0.03);
  const now = DEC + 2 * HOUR + 20;
  await deleting("vm", now, 3);
  expect(await spent(now)).toBe(0.045);
  const finish = (proof: Parameters<typeof finishIssueVmAllocation>[1]["proof"], generation = 3) =>
    finishIssueVmAllocation(db, { provider: "hetzner", vmId: "vm", generation, now, proof });
  expect(await finish({ kind: "not_allocated" })).toBe(false);
  expect(await finish({ kind: "deleted", ...identity, primaryIpv4Id: "99" })).toBe(false);
  expect(await finish({ kind: "deleted", ...identity }, 2)).toBe(false);
  expect(await db.run(hasOpenHetznerAllocationSteps)).toBe(true);
  expect(await ledger()).toMatchObject([{ amountMicros: 360_000n }]);
  expect(await finish({ kind: "deleted", ...identity })).toBe(true);
  expect(await ledger()).toMatchObject([{ amountMicros: 45_000n, seconds: 7200n }]);
  expect(await finish({ kind: "deleted", ...identity })).toBe(true);
  expect(await db.run(hasOpenHetznerAllocationSteps)).toBe(false);
  expect(await spent(DEC + 10 * HOUR)).toBe(0.045);
  expect(await spend(db, "unrelated-workspace", DEC + 10 * HOUR)).toBe(0);
});

test("lost create remains reserved until authoritative absence proof", async () => {
  const { db, create, deleting, spend: spent } = await fixture();
  await create("vm");
  await reserve(db, "vm");
  const now = DEC + 5 * HOUR;
  await deleting("vm", now);
  expect(await spent(now)).toBe(0.075);
  expect(
    await finishIssueVmAllocation(db, {
      provider: "hetzner",
      vmId: "vm",
      generation: 2,
      now,
      proof: { kind: "not_allocated" },
    }),
  ).toBe(true);
  expect(await spent(now + HOUR)).toBe(0);
  await create("next", now);
  expect(await reserve(db, "next", { now })).toEqual({
    ok: true,
  });
});

test("a month boundary does not reset an open VM's billing reservation", async () => {
  const { db, create, spend: spent } = await fixture();
  await create("vm", DEC - 60_000);
  await reserve(db, "vm", { now: DEC - 60_000 });
  expect(await spent(DEC - 1)).toBe(0.015);
  expect(await spent(DEC)).toBe(0.015);
  expect(await spent(DEC + HOUR + 1)).toBe(0.03);
});

const dashboard = {
  controlPlaneUrl: "https://paws.example.com",
};
const settings = {
  token: "old-project",
  location: "fsn1",
  serverType: "cx23",
  firewallId: "",
  placement: true,
};

async function configured(db: Db) {
  let token: string | null = null;
  let whileChecking = async () => {};
  let failToken = false;
  let serverHourlyUsdMicros = 14_000;
  const deps: HetznerSetupDeps = {
    readToken: () => token,
    saveToken: async (value) => {
      if (failToken) throw new Error("disk full");
      token = value;
    },
    inspect: async () => {
      await whileChecking();
      return { size: { vcpus: 2, memoryGb: 4, diskGb: 40 }, architecture: "amd64" };
    },
    prices: async () => ({ serverHourlyUsdMicros, primaryIpv4HourlyUsdMicros: 1_000 }),
    runnerVersion: async () => CURRENT_RUNNER_RELEASE,
    runnerSha256: async () => "b".repeat(64),
  };
  await (await openHetznerUiSetup(db, dashboard)).save(settings, deps);
  const running = await openHetznerUiSetup(db, dashboard);
  const create = (vmId: string, setup = running) =>
    reserve(db, vmId, {
      installationId: setup.config!.installationId,
      settingsCurrent: setup.settingsCurrent,
    });
  return {
    deps,
    running,
    create,
    token: () => token,
    during: (work: () => Promise<void>) => (whileChecking = work),
    failToken: (value: boolean) => (failToken = value),
    hetznerPrice: (micros: number) => (serverHourlyUsdMicros = micros),
  };
}

test("a VM created while Paws checks a new token keeps the token that can delete it", async () => {
  const { db, create: vm } = await fixture();
  await vm("vm");
  const { deps, running, create, token, during } = await configured(db);
  during(async () => expect(await create("vm")).toEqual({ ok: true }));
  await expect(running.save({ token: "new-project" }, deps)).rejects.toThrow("still open");
  expect(token()).toBe("old-project");
  const kept = await openHetznerUiSetup(db, dashboard);
  expect(kept.config!.installationId).toBe(running.config!.installationId);
});

test("a new token starts a new installation, and the running Paws creates nothing until it restarts", async () => {
  const { db, create: vm } = await fixture();
  await vm("vm");
  const { deps, running, create, token } = await configured(db);
  await running.save({ token: "new-project" }, deps);
  expect(token()).toBe("new-project");
  expect(await create("vm")).toEqual({ ok: false, reason: "settings_changed" });
  const restarted = await openHetznerUiSetup(db, dashboard);
  expect(restarted.config!.placement).toBe(true);
  expect(restarted.config!.installationId).not.toBe(running.config!.installationId);
  expect(await create("vm", restarted)).toEqual({ ok: true });
});

test("a price change keeps the installation, and a token that can't be stored leaves placement off", async () => {
  const { db, create: vm } = await fixture();
  await vm("vm");
  const { deps, running, create, token, failToken, hetznerPrice } = await configured(db);
  hetznerPrice(13_000);
  await running.save({}, deps);
  const priced = await openHetznerUiSetup(db, dashboard);
  expect(priced.config!.installationId).toBe(running.config!.installationId);
  expect(priced.config!.quote).toMatchObject({ serverHourlyUsdMicros: 13_000 });
  failToken(true);
  await expect(running.save({ token: "new-project" }, deps)).rejects.toThrow("disk full");
  expect(token()).toBe("old-project");
  expect(await create("vm")).toEqual({ ok: false, reason: "settings_changed" });
  expect((await openHetznerUiSetup(db, dashboard)).config!.placement).toBe(false);
  failToken(false);
  await running.save({ token: "new-project", placement: true }, deps);
  expect((await openHetznerUiSetup(db, dashboard)).config!.placement).toBe(true);
});

test("two admins saving at once don't overwrite each other", async () => {
  const { db } = await fixture();
  const { deps, running, during } = await configured(db);
  during(async () => {
    during(async () => {});
    await running.save({ placement: false }, deps);
  });
  await expect(running.save({ location: "nbg1" }, deps)).rejects.toThrow("Someone else changed");
  expect(await running.values()).toMatchObject({ location: "fsn1", placement: false });
});

test("an interrupted token change cannot re-enable placement with the previous project", async () => {
  const { db } = await fixture();
  const { deps, running, failToken, token } = await configured(db);
  failToken(true);
  await expect(running.save({ token: "new-project", location: "nbg1" }, deps)).rejects.toThrow(
    "disk full",
  );
  const restarted = await openHetznerUiSetup(db, dashboard);
  expect(restarted.config!.placement).toBe(false);
  expect(token()).toBe("old-project");
  failToken(false);
  await expect(restarted.save({ placement: true }, deps)).rejects.toThrow("token");
  expect((await openHetznerUiSetup(db, dashboard)).config!.placement).toBe(false);
  await restarted.save({ token: "new-project", placement: true }, deps);
  expect(token()).toBe("new-project");
  expect((await openHetznerUiSetup(db, dashboard)).config!.placement).toBe(true);
});
