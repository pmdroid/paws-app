import { openStoreWithAgents } from "./agent-facts";
import { expect, test } from "bun:test";
import {
  advanceOutboxSessionSteps,
  attachSessionUpdatesSteps,
  claimOutboxHeads,
  completeOutbox,
  enqueueOutbox,
  getOutboxSteps,
  stopOutboxSessionSteps,
  type Db,
  type Q,
  type Steps,
} from "../src/db";
import { pgliteServer, sqlRows } from "./pglite";
import { waitFor } from "./wait-for";

const LOCK_WAITS = "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock'";

async function racing<T, U>(
  first: Db,
  other: Db,
  held: (q: Q, pause: () => Steps<void>) => Steps<T>,
  racer: () => Promise<U>,
): Promise<[T, U]> {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const a = first.transaction((q) =>
    held(q, function* () {
      entered.resolve();
      yield* q.exec(release.promise);
    }),
  );
  await entered.promise;
  let settled = false;
  const b = racer().finally(() => {
    settled = true;
  });
  if (process.env.PAWS_TEST_DATABASE_URL)
    await waitFor(async () => settled || (await sqlRows(first, LOCK_WAITS)).length > 0);
  release.resolve();
  return await Promise.all([a, b]);
}

async function twoConnections() {
  const server = await pgliteServer();
  const other = await openStoreWithAgents({ url: server.url, pgliteDir: "" });
  return {
    first: server.store,
    other: other.store,
    async close() {
      await other.close();
      await server.close();
    },
  };
}

test("a session advance racing a Stop takes the next generation instead of reopening Stop's", async () => {
  const { first, other, close } = await twoConnections();
  try {
    const [stopped, advanced] = await racing(
      first,
      other,
      function* (q, pause) {
        const generation = yield* stopOutboxSessionSteps(q, "linear", "ses", 1);
        yield* pause();
        return generation;
      },
      () => other.transaction((q) => advanceOutboxSessionSteps(q, "linear", "ses", { now: 2 })),
    );
    expect([stopped, advanced]).toEqual([1, 2]);
    const late = await enqueueOutbox(first, {
      target: "linear",
      op: "activity",
      orderingKey: "ses",
      generation: stopped,
      idempotencyKey: "after-stop",
      payload: { kind: "thought", body: "after Stop" },
      now: 3,
    });
    expect((await first.run((q) => getOutboxSteps(q, late)))?.status).toBe("dropped");
  } finally {
    await close();
  }
});

test("a session update a dispatcher claims while it is attached is not sent twice", async () => {
  const { first, other, close } = await twoConnections();
  try {
    const update = await enqueueOutbox(first, {
      target: "linear",
      op: "linear.session.update",
      orderingKey: "ses",
      idempotencyKey: "u",
      payload: { plan: ["x"] },
      now: 1_000,
    });
    const carrier = await enqueueOutbox(first, {
      target: "linear",
      op: "activity",
      orderingKey: "ses",
      idempotencyKey: "r",
      payload: { kind: "response", body: "done" },
      now: 1_000,
    });
    const [, sent] = await racing(
      first,
      other,
      function* (q, pause) {
        let selects = 0;
        const paused: Q = {
          orm: q.orm,
          t: q.t,
          one: (query) => q.one(query),
          exec: (query) => q.exec(query),
          transaction: (body) => q.transaction(body),
          *all(query) {
            const rows = yield* q.all(query);
            if ((selects += 1) === 1) yield* pause();
            return rows;
          },
        };
        yield* attachSessionUpdatesSteps(paused, carrier, 2_000);
      },
      async () => {
        const claimed = await claimOutboxHeads(other, { now: 2_000, workerId: "b" });
        for (const row of claimed) await completeOutbox(other, row, 2_000);
        return claimed.map((row) => row.id);
      },
    );
    expect(sent).not.toContain(update);
    expect((await first.run((q) => getOutboxSteps(q, carrier)))?.payload).toEqual({
      kind: "response",
      body: "done",
      session: { plan: ["x"] },
    });
  } finally {
    await close();
  }
});
