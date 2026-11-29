import { expect, test } from "bun:test";
import { afterCommit, postgresDb, type PgOrm } from "./db";

function fakePg(): PgOrm {
  return {
    transaction: async (body: (tx: PgOrm) => Promise<unknown>) => body(fakePg()),
  } as unknown as PgOrm;
}

for (const nested of [false, true]) {
  test(`run preserves committed hooks after a later failure, nested=${nested}`, async () => {
    const db = postgresDb(fakePg());
    const calls: string[] = [];
    await expect(
      db.run(function* (q) {
        if (nested) {
          yield* q.transaction(function* (tx) {
            yield* tx.exec(Promise.resolve());
            afterCommit(tx, () => calls.push("committed"));
          });
        } else {
          yield* q.exec(Promise.resolve());
          afterCommit(q, () => calls.push("committed"));
        }
        yield* q.exec(Promise.reject(new Error("later failure")));
      }),
    ).rejects.toThrow("later failure");
    expect(calls).toEqual(["committed"]);
  });
}

test("transaction discards hooks on rollback", async () => {
  const db = postgresDb(fakePg());
  const calls: string[] = [];
  await expect(
    db.transaction(function* (q) {
      yield* q.exec(Promise.resolve());
      afterCommit(q, () => calls.push("rolled back"));
      throw new Error("rollback");
    }),
  ).rejects.toThrow("rollback");
  expect(calls).toEqual([]);
});
