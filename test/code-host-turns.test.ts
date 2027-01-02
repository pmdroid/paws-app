import { afterAll, beforeAll, expect, test } from "bun:test";
import { createDatabaseTurn } from "../src/auth";
import { createCodeHostTurns } from "../src/code-host";
import { readSettingsByPrefixSteps, type Db } from "../src/db";
import { tempStore } from "./pglite";

let db: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await tempStore());
});
afterAll(() => close());

const turnRows = () => db.run((q) => readSettingsByPrefixSteps(q, "code-host-turn:"));

test("two processes never work on one key at once, and nothing stays behind", async () => {
  const processes = [1, 2].map(() => createCodeHostTurns(createDatabaseTurn(db, { pollMs: 1 })));
  let working = 0;
  let most = 0;
  const act = async () => {
    most = Math.max(most, ++working);
    await turnRows();
    working--;
  };
  await Promise.all([0, 1, 0, 1].map((index) => processes[index]!("row", undefined, act)));
  expect(most).toBe(1);
  expect(await turnRows()).toEqual(new Map());
});

test("one process keeps the order of its calls, and a failure frees the turn", async () => {
  const inTurn = createCodeHostTurns(createDatabaseTurn(db, { pollMs: 1 }));
  const order: number[] = [];
  const results = await Promise.allSettled(
    [1, 2, 3].map((call) =>
      inTurn("row", undefined, async () => {
        order.push(call);
        if (call === 1) throw new Error("failed");
      }),
    ),
  );
  expect(order).toEqual([1, 2, 3]);
  expect(results.map(({ status }) => status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
  expect(await turnRows()).toEqual(new Map());
});

test("another process takes over the turn of one that died", async () => {
  const held = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const dead = createCodeHostTurns(createDatabaseTurn(db))("row", undefined, () => {
    started.resolve();
    return held.promise;
  });
  await started.promise;
  const next = createCodeHostTurns(createDatabaseTurn(db, { abandonedMs: 20, pollMs: 1 }));
  let heldByNext: unknown;
  await next("row", undefined, async () => {
    // Invariant: The late end of the old holder leaves the turn of the new one alone.
    const before = await turnRows();
    held.resolve();
    await dead;
    heldByNext = await turnRows();
    expect(heldByNext).toEqual(before);
  });
  expect(heldByNext).toHaveProperty("size", 1);
  expect(await turnRows()).toEqual(new Map());
});

test("a stopped call doesn't wait for the turn", async () => {
  const held = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const first = createCodeHostTurns(createDatabaseTurn(db))("row", undefined, () => {
    started.resolve();
    return held.promise;
  });
  await started.promise;
  const stop = new AbortController();
  const second = createCodeHostTurns(createDatabaseTurn(db, { pollMs: 1 }))(
    "row",
    stop.signal,
    async () => "worked",
  );
  stop.abort(new Error("stopped"));
  await expect(second).rejects.toThrow("stopped");
  held.resolve();
  await first;
});
