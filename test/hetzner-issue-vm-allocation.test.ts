import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { writeInfraCostDay } from "../src/infra-costs/ledger";
import {
  pgSchema,
  insertQueuedItem,
  hasOpenHetznerAllocationSteps,
  saveIssueVmSpendSettingsSteps,
  type Db,
} from "../src/db";
import {
  finishHetznerIssueVmAllocation,
  recordHetznerIssueVmAllocation,
  reserveHetznerIssueVmAllocation,
  type HetznerAllocationQuote,
} from "../src/issue-vm/hetzner-allocation";
import { issueVmSpendSteps } from "../src/issue-vm/spend";
import { seed, withoutForeignKeys } from "./pglite-fixtures";
import { tempStore } from "./pglite";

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
      state: string;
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

const quote: HetznerAllocationQuote = {
  currency: "USD",
  location: "fsn1",
  serverType: "cx23",
  serverHourlyUsdMicros: 14_000,
  primaryIpv4HourlyUsdMicros: 1_000,
  hourlyCeilingUsdMicros: 15_000,
  expiresAt: DEC + HOUR,
};
const reserve = (
  db: Db,
  vmId: string,
  overrides: Partial<Parameters<typeof reserveHetznerIssueVmAllocation>[1]> = {},
) =>
  reserveHetznerIssueVmAllocation(db, {
    vmId,
    generation: 1,
    now: DEC,
    installationId: "canary",
    serverType: "cx23",
    location: "fsn1",
    quote,
    ...overrides,
  });

test("rejects exact profile mismatches, missing IPv4 prices, expiry, and stale claims", async () => {
  const { db, create } = await fixture();
  await create("vm");
  for (const patch of [
    { location: "ash" },
    { primaryIpv4HourlyUsdMicros: 0 },
    { hourlyCeilingUsdMicros: 14_999 },
    { expiresAt: DEC },
  ])
    expect(await reserve(db, "vm", { quote: { ...quote, ...patch } })).toEqual({
      ok: false,
      reason: "invalid_quote",
    });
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
  expect(await spent(DEC)).toBe(0.015);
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
    recordHetznerIssueVmAllocation(db, { vmId: "vm", generation, now: DEC + 1, identity });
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
  const finish = (
    proof: Parameters<typeof finishHetznerIssueVmAllocation>[1]["proof"],
    generation = 3,
  ) => finishHetznerIssueVmAllocation(db, { vmId: "vm", generation, now, proof });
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
    await finishHetznerIssueVmAllocation(db, {
      vmId: "vm",
      generation: 2,
      now,
      proof: { kind: "not_allocated" },
    }),
  ).toBe(true);
  expect(await spent(now + HOUR)).toBe(0);
  await create("next", now);
  expect(await reserve(db, "next", { now, quote: { ...quote, expiresAt: now + HOUR } })).toEqual({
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
