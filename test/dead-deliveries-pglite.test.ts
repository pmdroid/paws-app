import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  deadDeliveryItemIdSteps,
  listDeadDeliveriesSteps,
  retryDeadDeliverySteps,
  setJournalSink,
  type Db,
  type Q,
} from "../src/db";
import { describePglite, insertWorkItem, json, seed, type PgliteTestDb } from "./pglite-fixtures";

const open: PgliteTestDb[] = [];
let restore: () => void = () => {};
beforeEach(() => {
  restore = setJournalSink(() => {});
});
afterEach(async () => {
  restore();
  for (const handle of open.splice(0)) await handle.close();
});

async function deadItem(db: Db) {
  await insertWorkItem(db, "item-1");
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.question).values({
        id: "q-1",
        itemId: "item-1",
        sessionId: "session-1",
        body: "Which repository?",
        status: "open",
        createdAt: 0,
      }),
    (q) =>
      q.orm.insert(q.t.outbox).values([
        {
          target: "linear",
          op: "elicitation",
          orderingKey: "session-1",
          idempotencyKey: "question:q-1",
          payload: json(db, { questionId: "q-1", body: "Which repository?" }),
          status: "dead",
          attempts: 5,
          error: "boom",
          deliveryKind: "critical",
          deliveryGeneration: 0,
          createdAt: 300,
        },
        {
          target: "linear",
          op: "activity",
          idempotencyKey: "stop:item-1",
          payload: json(db, { itemId: "item-1" }),
          status: "dead",
          attempts: 5,
          deliveryKind: "stop",
          createdAt: 100,
        },
      ]),
    (q) =>
      q.orm.insert(q.t.job).values([
        {
          queue: "start",
          payload: json(db, { itemId: "item-1" }),
          status: "dead",
          attempts: 10,
          runAt: 0,
          lastError: "failed",
          itemVersion: 0,
          createdAt: 50,
          finishedAt: 200,
        },
        {
          queue: "resume",
          payload: json(db, { itemId: "item-1" }),
          status: "dead",
          attempts: 10,
          runAt: 0,
          itemVersion: 7,
          createdAt: 400,
        },
      ]),
  );
}

const jobRow = (q: Q, id: number) =>
  q.one(
    q.orm
      .select({
        status: q.t.job.status,
        attempts: q.t.job.attempts,
        payload: q.t.job.payload,
      })
      .from(q.t.job)
      .where(eq(q.t.job.id, id)),
  );

describePglite((connect) => {
  test("dead rows and jobs of an item list oldest first, with their item", async () => {
    const handle = await connect();
    open.push(handle);
    const { db } = handle;
    await deadItem(db);

    expect(await db.run((q) => listDeadDeliveriesSteps(q, "item-1"))).toEqual([
      {
        kind: "outbox",
        id: 2,
        name: "linear.activity",
        error: null,
        attempts: 5,
        createdAt: 100,
        at: 100,
        retryable: true,
      },
      {
        kind: "job",
        id: 1,
        name: "start",
        error: "failed",
        attempts: 10,
        createdAt: 50,
        at: 200,
        retryable: true,
      },
      {
        kind: "outbox",
        id: 1,
        name: "linear.elicitation",
        error: "boom",
        attempts: 5,
        createdAt: 300,
        at: 300,
        retryable: true,
      },
      {
        kind: "job",
        id: 2,
        name: "resume",
        error: null,
        attempts: 10,
        createdAt: 400,
        at: 400,
        retryable: false,
      },
    ]);
    expect(await db.run((q) => listDeadDeliveriesSteps(q, "item-2"))).toEqual([]);

    expect(await db.run((q) => deadDeliveryItemIdSteps(q, { kind: "outbox", id: 1 }))).toBe(
      "item-1",
    );
    expect(await db.run((q) => deadDeliveryItemIdSteps(q, { kind: "job", id: 1 }))).toBe("item-1");
    expect(await db.run((q) => deadDeliveryItemIdSteps(q, { kind: "job", id: 99 }))).toBeNull();
  });

  test("a retry revives a current dead row or job once and refuses an obsolete job", async () => {
    const handle = await connect();
    open.push(handle);
    const { db } = handle;
    await deadItem(db);

    const retry = (ref: { kind: "outbox" | "job"; id: number }, itemId = "item-1") =>
      db.transaction((q) => retryDeadDeliverySteps(q, itemId, ref, 9_000));
    expect(await retry({ kind: "outbox", id: 1 }, "item-2")).toBe(false);
    expect(await retry({ kind: "outbox", id: 1 })).toBe(true);
    expect(await retry({ kind: "outbox", id: 1 })).toBe(false);
    const row = await db.run((q) =>
      q.one(q.orm.select().from(q.t.outbox).where(eq(q.t.outbox.id, 1))),
    );
    expect(row).toMatchObject({
      status: "pending",
      maxAttempts: 10,
      notBefore: 9_000,
    });

    expect(await retry({ kind: "job", id: 2 })).toBe(false);
    expect(await retry({ kind: "job", id: 1 })).toBe(true);
    expect(await db.run((q) => jobRow(q, 1))).toMatchObject({
      status: "pending",
      attempts: 0,
    });
  });
});
