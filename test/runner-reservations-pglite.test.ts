import { afterEach, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import {
  RUNNER_RESERVATION_MS,
  pgSchema,
  heartbeatInstance,
  releaseRunnerReservation,
  reserveRunnerSlot,
  runnerReservationHolder,
  reserveRunnerSlotSteps,
  unassignedRunnerReservations,
  unassignedRunnerReservationsSteps,
  type Db,
} from "../src/db";
import { runnerFixtureInstance } from "./runner-instance-fixture";
import { describePglite, type PgliteTestDb } from "./pglite-fixtures";

const open: PgliteTestDb[] = [];
afterEach(async () => {
  for (const handle of open.splice(0)) await handle.close();
});

async function withoutForeignKeys(db: Db): Promise<void> {
  await db.orm.execute(sql`SET session_replication_role = replica`);
}

async function assign(db: Db, runId: string, runnerId: string): Promise<void> {
  const row = {
    runId,
    runnerId,
    workspaceId: "acme",
    generation: 1,
    runnerFence: 0,
    commandId: `command-${runId}`,
    leaseUntil: Number.MAX_SAFE_INTEGER,
  };
  await db.orm.insert(pgSchema.runnerWork).values(row);
}

describePglite((connect) => {
  test("one instance holds a run's reservation until its owner goes stale, and counts show other instances' unassigned ones", async () => {
    const handle = await connect();
    open.push(handle);
    const { db } = handle;
    await withoutForeignKeys(db);
    const now = 1_800_000_000_000;
    const first = await runnerFixtureInstance(db, now);
    const second = await runnerFixtureInstance(db, now);

    expect(
      await reserveRunnerSlot(db, {
        runId: "run-1",
        runnerId: "acme-box",
        instanceId: first,
        now,
      }),
    ).toBe(true);
    expect(
      await reserveRunnerSlot(db, {
        runId: "run-1",
        runnerId: "acme-box",
        instanceId: second,
        now,
      }),
    ).toBe(false);
    expect(await runnerReservationHolder(db, "run-1", now)).toBe(first);
    expect(await unassignedRunnerReservations(db, now, second)).toEqual(new Map([["acme-box", 1]]));
    expect(await unassignedRunnerReservations(db, now, first)).toEqual(new Map());
    expect(await unassignedRunnerReservations(db, now, second, "run-1")).toEqual(new Map());

    await assign(db, "run-1", "acme-box");
    expect(await unassignedRunnerReservations(db, now, second)).toEqual(new Map());

    const later = now + RUNNER_RESERVATION_MS / 2;
    await heartbeatInstance(db, second, later);
    expect(await runnerReservationHolder(db, "run-1", later)).toBeNull();
    expect(
      await reserveRunnerSlot(db, {
        runId: "run-1",
        runnerId: "acme-box",
        instanceId: second,
        now: later,
      }),
    ).toBe(true);
    expect(await runnerReservationHolder(db, "run-1", later)).toBe(second);

    await releaseRunnerReservation(db, "run-1", first);
    expect(await runnerReservationHolder(db, "run-1", later)).toBe(second);
    await releaseRunnerReservation(db, "run-1", second);
    expect(await runnerReservationHolder(db, "run-1", later)).toBeNull();
  });

  test("a reservation counts until its own run has work on that runner", async () => {
    const handle = await connect();
    open.push(handle);
    const { db } = handle;
    await withoutForeignKeys(db);
    const now = 1_800_000_000_000;
    const first = await runnerFixtureInstance(db, now);
    const second = await runnerFixtureInstance(db, now);
    for (const runId of ["run-1", "run-2", "run-3"])
      await db.run((q) =>
        reserveRunnerSlotSteps(q, {
          runId,
          runnerId: "acme-box",
          instanceId: first,
          now,
        }),
      );
    await assign(db, "run-1", "acme-box");
    await assign(db, "run-2", "acme-other");
    expect(await db.run((q) => unassignedRunnerReservationsSteps(q, now, second))).toEqual(
      new Map([["acme-box", 2]]),
    );
  });
});
