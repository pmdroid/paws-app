import { expect, test } from "bun:test";
import { observeDb, type Db } from "./db";

test("observeDb times run and transaction without changing their results", async () => {
  let at = 0;
  const inner = {
    orm: {},
    run: async () => {
      at += 30;
      return "ran";
    },
    transaction: async () => {
      at += 70;
      throw new Error("rolled back");
    },
  } as unknown as Db;
  const recorded: number[] = [];
  const db = observeDb(
    inner,
    (ms) => recorded.push(ms),
    () => at,
  );
  expect(
    await db.run(function* () {
      yield* [];
      return "ran";
    }),
  ).toBe("ran");
  await expect(db.transaction(function* () {})).rejects.toThrow("rolled back");
  expect(db.orm).toBe(inner.orm);
  expect(recorded).toEqual([30, 70]);
});

test("db.run and db.transaction report the name of the Steps function they ran", async () => {
  const inner = { orm: {}, run: async () => {}, transaction: async () => {} } as unknown as Db;
  const sites: string[] = [];
  const db = observeDb(inner, (_ms, site) => sites.push(site));
  await db.run(function* runnerOccupancySteps() {});
  await db.transaction((q) => q.exec(Promise.resolve()));
  expect(sites).toEqual(["runnerOccupancySteps", "anonymous"]);
});
