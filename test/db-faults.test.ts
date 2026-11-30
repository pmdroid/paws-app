import { afterEach, describe, expect, test } from "bun:test";
import {
  claimNextJob,
  enqueueJob,
  enqueueJobSteps,
  enqueueOutboxSteps,
  onOutboxReady,
  pgSchema,
} from "../src/db";
import { faultyStore, secondConnection } from "./db-faults";
import { serverPostgres, sqlRows, tempStore } from "./pglite";

const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

describe("faultyStore", () => {
  test("a transaction whose third query fails leaves no partial rows", async () => {
    const store = await tempStore();
    closers.push(store.close);
    const faulty = faultyStore(store.db, { match: pgSchema.job, nth: 3 });

    const attempt = faulty.transaction(function* (q) {
      for (const queue of ["first", "second", "third"]) yield* enqueueJobSteps(q, { queue });
    });

    await expect(attempt).rejects.toMatchObject({ code: "ERR_POSTGRES_CONNECTION_CLOSED" });
    expect(faulty.matched).toBe(3);
    expect(await sqlRows(store.db, "SELECT id FROM job")).toEqual([]);
  });

  test("throws the chosen error and passes other queries through", async () => {
    const store = await tempStore();
    closers.push(store.close);
    const chosen = new Error("disk full");
    const faulty = faultyStore(store.db, { match: 'insert into "job"', nth: 2, fail: chosen });

    expect(await faulty.run((q) => enqueueJobSteps(q, { queue: "kept" }))).toBeGreaterThan(0);
    await expect(faulty.run((q) => enqueueJobSteps(q, { queue: "lost" }))).rejects.toBe(chosen);
    expect(await faulty.run((q) => enqueueJobSteps(q, { queue: "after" }))).toBeGreaterThan(0);
    expect(
      (await sqlRows<{ queue: string }>(store.db, "SELECT queue FROM job ORDER BY id")).map(
        (row) => row.queue,
      ),
    ).toEqual(["kept", "after"]);
  });
  test("afterCommit hooks wait for the commit and are dropped on rollback", async () => {
    const store = await tempStore();
    closers.push(store.close);
    const faulty = faultyStore(store.db, { match: "never matches" });
    const ready: number[] = [];
    const stop = onOutboxReady((at) => ready.push(at));
    closers.push(async () => stop());
    const row = (key: string) => ({
      target: "linear" as const,
      op: "activity",
      idempotencyKey: key,
      now: 7,
    });

    const rolledBack = faulty.transaction(function* (q) {
      yield* enqueueOutboxSteps(q, row("lost"));
      expect(ready).toEqual([]);
      throw new Error("roll back");
    });
    await expect(rolledBack).rejects.toThrow("roll back");
    expect(ready).toEqual([]);

    await faulty.transaction(function* (q) {
      yield* enqueueOutboxSteps(q, row("kept"));
      expect(ready).toEqual([]);
    });
    expect(ready.length).toBeGreaterThan(0);
  });
});

describe.skipIf(!process.env.PAWS_TEST_DATABASE_URL)("secondConnection", () => {
  test("two connections claiming the same job end with exactly one claim", async () => {
    const server = await serverPostgres(process.env.PAWS_TEST_DATABASE_URL!);
    closers.push(server.close);
    const other = secondConnection(server.url);
    closers.push(other.close);
    const id = await enqueueJob(server.store, { queue: "race" });

    const claims = await Promise.all([claimNextJob(server.store), claimNextJob(other.db)]);

    expect(claims.filter((claim) => claim !== null).map((claim) => claim!.id)).toEqual([id]);
    expect(
      await sqlRows(other.db, "SELECT status, attempts::int AS attempts FROM job WHERE id = ?", [
        id,
      ]),
    ).toEqual([{ status: "running", attempts: 1 }]);
  });
});
