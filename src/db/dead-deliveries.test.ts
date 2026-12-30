import { afterEach, beforeEach, describe, expect, onTestFinished, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { FakeClock, JOB_KIND } from "../core";
import {
  OutboxDispatcher,
  claimNextJob,
  enqueueJob,
  enqueueOutbox,
  failJob,
  getJob,
  insertQueuedItem,
  jobVersionCurrent,
  listDeadDeliveries,
  listOutbox,
  retryDeadDelivery,
  setJournalSink,
  type Db,
} from "./index";
import { seed } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";

type ItemState = "awaiting_input" | "running";

function setItemState(db: Db, id: string, state: ItemState) {
  return seed(db, (q) => q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, id)));
}

function addQuestion(db: Db, id: string, itemId: string, sessionId: string, body: string) {
  return seed(db, (q) =>
    q.orm
      .insert(q.t.question)
      .values({ id, itemId, sessionId, body, status: "open", createdAt: 0 }),
  );
}

let lines: string[] = [];
let restore: () => void = () => {};
beforeEach(() => {
  lines = [];
  restore = setJournalSink((line) => lines.push(line));
});
afterEach(() => restore());

async function harness() {
  const clock = new FakeClock(5_000);
  const { db, close } = await tempStore();
  onTestFinished(close);
  const dispatcher = new OutboxDispatcher(db, clock, { backoffBaseMs: 1_000 });
  return { clock, db, dispatcher };
}

async function waiting(db: Db, id: string, session: string): Promise<void> {
  await insertQueuedItem(db, { id, sessionKey: session });
  await setItemState(db, id, "awaiting_input");
  await addQuestion(db, `q-${id}`, id, session, "Which repository?");
}

async function post(db: Db, id: string, session: string): Promise<number> {
  return await enqueueOutbox(db, {
    target: "linear",
    op: "activity",
    orderingKey: session,
    idempotencyKey: `${id}:status`,
    payload: {
      itemId: id,
      sessionId: session,
      kind: "thought",
      body: "Which repository?",
    },
    maxAttempts: 1,
  });
}

async function deliverAll(dispatcher: OutboxDispatcher, clock: FakeClock, rounds = 4) {
  for (let round = 0; round < rounds; round += 1) {
    await dispatcher.tick();
    await dispatcher.idle();
    clock.advance(60_000);
  }
}

describe("dead outbox rows and jobs", () => {
  test("a dead row writes one journal line with the item, the kind and the last error", async () => {
    const { clock, db, dispatcher } = await harness();
    await insertQueuedItem(db, { id: "item-a", sessionKey: "ses-a" });
    await enqueueOutbox(db, {
      target: "linear",
      op: "activity",
      orderingKey: "ses-a",
      idempotencyKey: "a1",
      payload: { itemId: "item-a", kind: "thought", body: "Started." },
      maxAttempts: 2,
    });
    dispatcher.setHandler(() => {
      throw new Error("Linear\nsaid no");
    });
    await deliverAll(dispatcher, clock);
    expect(lines.filter((line) => line.startsWith("outbox "))).toEqual([
      "outbox 1 linear.activity dead item=item-a attempts=2/2 error=Linear said no",
    ]);
  });

  test("a dead job writes one journal line whatever its queue", async () => {
    const { db } = await harness();
    await enqueueJob(db, {
      queue: JOB_KIND.ciHistory,
      payload: { itemId: "item-a" },
      maxAttempts: 1,
      now: 0,
    });
    const job = await claimNextJob(db, {
      workerId: "w",
      now: 1_000,
      queues: [JOB_KIND.ciHistory],
    });
    await failJob(db, job!, new Error("gone"), { now: 1_000 });
    expect(lines.filter((line) => line.startsWith("job "))).toEqual([
      `job 1 ${JOB_KIND.ciHistory} dead item=item-a attempts=1/1 error=gone`,
    ]);
  });

  test("retry puts a dead row or job of the item back to pending", async () => {
    const { clock, db, dispatcher } = await harness();
    await waiting(db, "item-q", "ses-q");
    await setItemState(db, "item-q", "running");
    await post(db, "item-q", "ses-q");
    dispatcher.setHandler(() => {
      throw new Error("timeout");
    });
    await deliverAll(dispatcher, clock);
    await enqueueJob(db, {
      queue: JOB_KIND.resume,
      payload: { itemId: "item-q" },
      maxAttempts: 1,
    });
    const job = await claimNextJob(db, { workerId: "w", queues: [JOB_KIND.resume] });
    await failJob(db, job!, new Error("runner lost"));
    expect((await listDeadDeliveries(db, "item-q")).map((dead) => [dead.kind, dead.name])).toEqual([
      ["outbox", "linear.activity"],
      ["job", JOB_KIND.resume],
    ]);

    expect(await retryDeadDelivery(db, "other", { kind: "job", id: job!.id })).toBe(false);
    expect((await listDeadDeliveries(db, "item-q")).map((dead) => dead.retryable)).toEqual([
      true,
      true,
    ]);
    expect(await retryDeadDelivery(db, "item-q", { kind: "job", id: job!.id })).toBe(true);
    expect((await getJob(db, job!.id))?.status).toBe("pending");
    expect(await jobVersionCurrent(db, job!)).toBe(true);
    expect(await retryDeadDelivery(db, "item-q", { kind: "outbox", id: 1 }, clock.now())).toBe(
      true,
    );
    expect(await listDeadDeliveries(db, "item-q")).toEqual([]);

    dispatcher.setHandler(() => {});
    await deliverAll(dispatcher, clock, 1);
    expect((await listOutbox(db, "ses-q")).map((row) => row.status)).toEqual(["sent"]);
    expect(lines).toContain("outbox 1 retried item=item-q");
  });

  test("a dead job from an earlier item version is listed but never retried", async () => {
    const { db } = await harness();
    await waiting(db, "item-q", "ses-q");
    await enqueueJob(db, {
      queue: JOB_KIND.resume,
      payload: { itemId: "item-q" },
      maxAttempts: 1,
    });
    const job = await claimNextJob(db, { workerId: "w", queues: [JOB_KIND.resume] });
    await failJob(db, job!, new Error("runner lost"));
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ version: sql`${q.t.workItem.version} + 1` })
        .where(eq(q.t.workItem.id, "item-q")),
    );

    expect(
      (await listDeadDeliveries(db, "item-q")).map((dead) => [dead.kind, dead.retryable]),
    ).toEqual([["job", false]]);
    expect(await retryDeadDelivery(db, "item-q", { kind: "job", id: job!.id })).toBe(false);
    expect((await getJob(db, job!.id))?.status).toBe("dead");
    expect(await jobVersionCurrent(db, job!)).toBe(false);
  });
});
