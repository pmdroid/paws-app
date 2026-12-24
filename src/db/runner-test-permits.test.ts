import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { RUNNER_LEASE_GRACE_MS } from "../runner-protocol";
import {
  releaseTestPermit,
  runnerTestCapacitySteps,
  takeTestPermit,
  TEST_PERMIT_TTL_MS,
  type Db,
} from "./index";
import { seed, withoutForeignKeys } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";
import { seedCommand, seedRunner, seedWork } from "../../test/runner-rows";

const NOW = 1_000_000;
const closes: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(closes.splice(0).map((close) => close()));
});

async function store(
  work: Record<string, { runnerId: string; leaseUntil?: number; endedAt?: number }>,
) {
  const { db, close } = await tempStore();
  closes.push(close);
  await withoutForeignKeys(db);
  for (const [runId, { runnerId, ...row }] of Object.entries(work))
    await seedWork(db, runId, runnerId, row);
  return db;
}

const take = (db: Db, runId: string, runnerId = "r1", now = NOW) =>
  takeTestPermit(db, { runId, runnerId, now });

test("two test checks on one runner take the permit one after the other, in order", async () => {
  const db = await store({
    a: { runnerId: "r1", endedAt: NOW },
    b: { runnerId: "r1", endedAt: NOW },
    c: { runnerId: "r1" },
  });
  expect(await take(db, "a")).toEqual({ granted: true });
  expect(await take(db, "b", "r1", NOW + 1)).toMatchObject({ granted: false, holder: "a" });
  expect(await take(db, "c", "r1", NOW + 2)).toMatchObject({ granted: false, holder: "a" });
  expect(await take(db, "a")).toEqual({ granted: true });
  await releaseTestPermit(db, "a", NOW + 3);
  expect(await take(db, "c", "r1", NOW + 3)).toMatchObject({ granted: false, holder: null });
  expect(await take(db, "b", "r1", NOW + 4)).toEqual({ granted: true });
  expect(await take(db, "c", "r1", NOW + 5)).toMatchObject({ granted: false, holder: "b" });
  await releaseTestPermit(db, "b", NOW + 6);
  expect(await take(db, "c", "r1", NOW + 6)).toEqual({ granted: true });
});

test("test checks on different runners hold permits at the same time", async () => {
  const db = await store({ a: { runnerId: "r1" }, b: { runnerId: "r2" } });
  expect(await take(db, "a", "r1")).toEqual({ granted: true });
  expect(await take(db, "b", "r2")).toEqual({ granted: true });
});

test("concurrent takes grant the permit once", async () => {
  const db = await store({ a: { runnerId: "r1" }, b: { runnerId: "r1" } });
  const results = await Promise.all([take(db, "a"), take(db, "b")]);
  expect(results.filter((result) => result.granted)).toHaveLength(1);
});

test("an expired holder lease frees the permit", async () => {
  const db = await store({ a: { runnerId: "r1", leaseUntil: NOW + 1_000 }, b: { runnerId: "r1" } });
  expect(await take(db, "a")).toEqual({ granted: true });
  expect(await take(db, "b")).toMatchObject({ granted: false, holder: "a" });
  const lost = NOW + 1_000 + RUNNER_LEASE_GRACE_MS;
  expect(await take(db, "b", "r1", lost - 1)).toMatchObject({ granted: false, holder: "a" });
  expect(lost).toBeLessThan(NOW + TEST_PERMIT_TTL_MS);
  expect(await take(db, "b", "r1", lost)).toEqual({ granted: true });
});

test("a run placed but not yet assigned holds its place until its permit row expires", async () => {
  const db = await store({});
  expect(await take(db, "a")).toEqual({ granted: true });
  expect(await take(db, "b", "r1", NOW + 1)).toMatchObject({ granted: false, holder: "a" });
  expect(await take(db, "a", "r1", NOW + TEST_PERMIT_TTL_MS - 1)).toEqual({ granted: true });
  expect(await take(db, "b", "r1", NOW + TEST_PERMIT_TTL_MS + 1)).toMatchObject({
    holder: "a",
  });
  expect(await take(db, "b", "r1", NOW + 2 * TEST_PERMIT_TTL_MS)).toEqual({ granted: true });
});

test("a waiter keeps its first request time across takes", async () => {
  const db = await store({ a: { runnerId: "r1" }, b: { runnerId: "r1" } });
  await take(db, "a");
  expect(await take(db, "b", "r1", NOW + 5)).toMatchObject({ requestedAt: NOW + 5 });
  expect(await take(db, "b", "r1", NOW + 60_000)).toMatchObject({ requestedAt: NOW + 5 });
});

test("a holder kept across a restart stays the holder while its lease lives", async () => {
  const db = await store({ a: { runnerId: "r1", leaseUntil: NOW * 10 }, b: { runnerId: "r1" } });
  expect(await take(db, "a")).toEqual({ granted: true });
  const later = NOW + 2 * TEST_PERMIT_TTL_MS;
  expect(await take(db, "b", "r1", later)).toMatchObject({ granted: false, holder: "a" });
  expect(await take(db, "a", "r1", later)).toEqual({ granted: true });
});

test("a cancelled holder keeps the permit until the runner acknowledges the cancel", async () => {
  const db = await store({ a: { runnerId: "r1" }, b: { runnerId: "r1" } });
  expect(await take(db, "a")).toEqual({ granted: true });
  await releaseTestPermit(db, "a", NOW + 1);
  expect(await take(db, "b", "r1", NOW + 2)).toMatchObject({ granted: false, holder: "a" });
  await seedCommand(db, "cancel-a", {
    runnerId: "r1",
    runId: "a",
    kind: "cancel",
    acknowledgedAt: NOW + 3,
  });
  expect(await take(db, "b", "r1", NOW + 4)).toEqual({ granted: true });
});

test("a waiter that leaves the queue frees its place at once", async () => {
  const db = await store({ a: { runnerId: "r1" }, b: { runnerId: "r1" }, c: { runnerId: "r1" } });
  await take(db, "a");
  await take(db, "b", "r1", NOW + 1);
  await take(db, "c", "r1", NOW + 2);
  await releaseTestPermit(db, "b", NOW + 3);
  await releaseTestPermit(db, "a", NOW + 3);
  await seedCommand(db, "cancel-a", {
    runnerId: "r1",
    runId: "a",
    kind: "cancel",
    acknowledgedAt: NOW,
  });
  expect(await take(db, "c", "r1", NOW + 4)).toEqual({ granted: true });
});

test("a holder whose test checks finished frees the permit while its run goes on", async () => {
  const db = await store({ a: { runnerId: "r1" }, b: { runnerId: "r1" } });
  expect(await take(db, "a")).toEqual({ granted: true });
  await releaseTestPermit(db, "a", NOW + 1, true);
  expect(await take(db, "b", "r1", NOW + 2)).toEqual({ granted: true });
});

async function host(cores?: number, gb = 0) {
  const db = await store({});
  await seedRunner(db, "r1");
  if (cores !== undefined)
    await seed(db, (q) =>
      q.orm.insert(q.t.runnerHostStatus).values({
        runnerId: "r1",
        cpuCount: cores,
        memoryTotalBytes: gb * 1024 ** 3,
        reportedAt: NOW,
      }),
    );
  return db;
}

const sized = (db: Db, runId: string, cpus: number, memoryGb: number, now = NOW) =>
  takeTestPermit(db, { runId, runnerId: "r1", now, cpus, memoryGb });

test("a 16-core, 32 GB runner runs three 4/8 checks, or five 1/1 beside one 4/8", async () => {
  const db = await host(16, 32);
  for (const run of ["a", "b", "c"]) expect(await sized(db, run, 4, 8)).toEqual({ granted: true });
  expect(await sized(db, "d", 4, 8)).toMatchObject({ granted: false, holder: "a", oversize: null });
  expect(await db.run((q) => runnerTestCapacitySteps(q, "r1"))).toEqual({
    cpus: 14,
    memoryGb: 28,
    override: null,
  });
  const light = await host(16, 32);
  expect(await sized(light, "heavy", 4, 8)).toEqual({ granted: true });
  for (const run of ["a", "b", "c", "d", "e"])
    expect(await sized(light, run, 1, 1)).toEqual({ granted: true });
});

test("an 8-core, 16 GB runner grants one of three concurrent 4/8 checks", async () => {
  const db = await host(8, 16);
  const results = await Promise.all(["a", "b", "c"].map((run) => sized(db, run, 4, 8)));
  expect(results.filter((result) => result.granted)).toHaveLength(1);
});

test("an oversize check waits for an empty lane, runs alone and says why", async () => {
  const db = await host(8, 16);
  expect(await sized(db, "a", 1, 1)).toEqual({ granted: true });
  expect(await sized(db, "big", 8, 32, NOW + 1)).toEqual({
    granted: false,
    holder: "a",
    requestedAt: NOW + 1,
    oversize: { cpus: 6, memoryGb: 12 },
  });
  await releaseTestPermit(db, "a", NOW + 2, true);
  expect(await sized(db, "big", 8, 32, NOW + 3)).toEqual({ granted: true });
  expect(await sized(db, "b", 1, 1, NOW + 4)).toMatchObject({ granted: false, holder: "big" });
});

test("a stored test capacity takes effect at the next grant; no host status means 4/8", async () => {
  const db = await host();
  expect(await sized(db, "a", 2, 4)).toEqual({ granted: true });
  expect(await sized(db, "b", 4, 8)).toMatchObject({ granted: false });
  await seed(db, (q) =>
    q.orm.update(q.t.runner).set({ testCpus: 8, testMemoryGb: 16 }).where(eq(q.t.runner.id, "r1")),
  );
  expect(await sized(db, "b", 4, 8)).toEqual({ granted: true });
});

test("a runner's test capacity keeps fractional GB of reported memory", async () => {
  const db = await host(8, 16.75);
  expect(await sized(db, "a", 4, 12.7)).toEqual({ granted: true });
  expect((await db.run((q) => runnerTestCapacitySteps(q, "r1"))).memoryGb).toBe(12.7);
});
