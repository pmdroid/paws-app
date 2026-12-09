import { afterEach, describe, expect, test } from "bun:test";
import { is } from "drizzle-orm";
import { PgUpdateBase } from "drizzle-orm/pg-core";
import { FakeClock, OUTBOX_ACTIVITY } from "../core";
import {
  OutboxDispatcher,
  applyWorkItemEventSteps,
  enqueueOutbox,
  enqueueOutboxOnce,
  enqueueOutboxSteps,
  getWorkItem,
  insertQueuedItem,
  listOutbox,
  setJournalSink,
  type Q,
  type Steps,
} from "./index";
import { tempStore } from "../../test/pglite";

const closes: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(closes.splice(0).map((close) => close()));
});

async function harness(batchSize = 32) {
  const clock = new FakeClock(5_000);
  const { db, close } = await tempStore();
  closes.push(close);
  const dispatcher = new OutboxDispatcher(db, clock, { batchSize, backoffBaseMs: 1_000 });
  return { clock, db, dispatcher };
}

async function handled(seen: string[], count: number) {
  while (seen.length < count) await Bun.sleep(1);
}

describe("transactional outbox", () => {
  test("a state change and its activity commit or roll back together", async () => {
    const { db } = await harness();
    const item = await insertQueuedItem(db, { sessionKey: "ses" });
    await expect(
      db.transaction(function* (q) {
        yield* applyWorkItemEventSteps(q, item.id, "dispatched");
        yield* enqueueOutboxSteps(q, {
          target: OUTBOX_ACTIVITY.target,
          op: OUTBOX_ACTIVITY.op,
          orderingKey: "ses",
          payload: { text: "Started." },
          idempotencyKey: "start",
        });
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect((await getWorkItem(db, item.id))?.state).toBe("queued");
    expect(await listOutbox(db)).toHaveLength(0);

    await db.transaction(function* (q) {
      yield* applyWorkItemEventSteps(q, item.id, "dispatched");
      yield* enqueueOutboxSteps(q, {
        target: OUTBOX_ACTIVITY.target,
        op: OUTBOX_ACTIVITY.op,
        orderingKey: "ses",
        payload: { text: "Started." },
        idempotencyKey: "start",
      });
    });
    expect((await getWorkItem(db, item.id))?.state).toBe("running");
    expect((await listOutbox(db, "ses")).map((message) => message.payload)).toEqual([
      { text: "Started." },
    ]);
  });

  test("the same idempotency key is stored once", async () => {
    const { db } = await harness();
    const first = await enqueueOutboxOnce(db, {
      target: "linear",
      op: "activity",
      orderingKey: "ses",
      idempotencyKey: "wake:1",
      payload: { text: "a" },
    });
    const second = await enqueueOutboxOnce(db, {
      target: "linear",
      op: "activity",
      orderingKey: "ses",
      idempotencyKey: "wake:1",
      payload: { text: "b" },
    });
    expect(second).toBe(first);
    expect(await listOutbox(db)).toHaveLength(1);
  });

  test("sessions stay ordered, and a stuck session does not block the others", async () => {
    const { clock, db, dispatcher } = await harness(1);
    await enqueueOutbox(db, {
      target: "linear",
      op: "activity",
      orderingKey: "A",
      idempotencyKey: "A1",
      payload: { n: "A1" },
      now: clock.now(),
    });
    await enqueueOutbox(db, {
      target: "linear",
      op: "activity",
      orderingKey: "A",
      idempotencyKey: "A2",
      payload: { n: "A2" },
      now: clock.now(),
    });
    clock.advance(1);
    await enqueueOutbox(db, {
      target: "linear",
      op: "activity",
      orderingKey: "B",
      idempotencyKey: "B1",
      payload: { n: "B1" },
      now: clock.now(),
    });
    let releaseA = (): void => {};
    const seen: string[] = [];
    dispatcher.setHandler(async (message) => {
      const payload = message.payload as { n: string };
      seen.push(payload.n);
      if (payload.n === "A1") {
        await new Promise<void>((resolve) => {
          releaseA = () => resolve();
        });
      }
    });

    await dispatcher.tick();
    await handled(seen, 1);
    expect(seen).toEqual(["A1"]);
    await dispatcher.tick();
    await handled(seen, 2);
    expect(seen).toEqual(["A1", "B1"]);
    expect(
      (await listOutbox(db, "A")).find((message) => (message.payload as { n: string }).n === "A2")
        ?.status,
    ).toBe("pending");
    expect((await listOutbox(db, "B"))[0]?.status).toBe("sent");

    releaseA();
    await dispatcher.idle();
    await dispatcher.tick();
    await dispatcher.idle();
    expect(seen).toEqual(["A1", "B1", "A2"]);
    expect((await listOutbox(db, "A")).every((message) => message.status === "sent")).toBe(true);
  });

  test("a failed head holds only its own session", async () => {
    const { db, dispatcher } = await harness();
    await enqueueOutbox(db, {
      target: "linear",
      op: "activity",
      orderingKey: "A",
      idempotencyKey: "A1",
      payload: { n: "A1" },
      maxAttempts: 1,
    });
    await enqueueOutbox(db, {
      target: "linear",
      op: "activity",
      orderingKey: "A",
      idempotencyKey: "A2",
      payload: { n: "A2" },
    });
    await enqueueOutbox(db, {
      target: "linear",
      op: "activity",
      orderingKey: "B",
      idempotencyKey: "B1",
      payload: { n: "B1" },
    });
    await enqueueOutbox(db, {
      target: "linear",
      op: "activity",
      orderingKey: "B",
      idempotencyKey: "B2",
      payload: { n: "B2" },
    });
    dispatcher.setHandler((message) => {
      if (message.orderingKey === "A") throw new Error("nope");
    });

    await dispatcher.tick();
    await dispatcher.idle();
    expect((await listOutbox(db, "A"))[0]?.status).toBe("dead");
    expect((await listOutbox(db, "A"))[1]?.status).toBe("pending");
    expect((await listOutbox(db, "B"))[0]?.status).toBe("sent");
    expect((await listOutbox(db, "B"))[1]?.status).toBe("pending");

    await dispatcher.tick();
    await dispatcher.idle();
    expect((await listOutbox(db, "A"))[1]?.status).toBe("pending");
    expect((await listOutbox(db, "B"))[1]?.status).toBe("sent");
  });

  test("an acknowledgement retry waits five seconds and keeps session order", async () => {
    const { clock, db, dispatcher } = await harness();
    await enqueueOutbox(db, {
      target: "linear",
      op: "activity",
      orderingKey: "A",
      idempotencyKey: "A1",
      payload: { n: "A1", webhookAcknowledgement: true },
      now: clock.now(),
    });
    await enqueueOutbox(db, {
      target: "linear",
      op: "activity",
      orderingKey: "A",
      idempotencyKey: "A2",
      payload: { n: "A2" },
      now: clock.now(),
    });
    await enqueueOutbox(db, {
      target: "linear",
      op: "activity",
      orderingKey: "B",
      idempotencyKey: "B1",
      payload: { n: "B1" },
      now: clock.now(),
    });
    let aFailures = 0;
    dispatcher.setHandler((message) => {
      if (message.orderingKey !== "A") return;
      aFailures += 1;
      if (aFailures === 1) throw new Error("blip");
    });

    await dispatcher.tick();
    await dispatcher.idle();
    expect((await listOutbox(db, "B"))[0]?.status).toBe("sent");
    expect((await listOutbox(db, "A"))[0]?.status).toBe("pending");
    expect((await listOutbox(db, "A"))[1]?.status).toBe("pending");

    clock.advance(4_999);
    await dispatcher.tick();
    await dispatcher.idle();
    expect((await listOutbox(db, "A"))[0]?.status).toBe("pending");

    clock.advance(1);
    await dispatcher.tick();
    await dispatcher.idle();
    expect((await listOutbox(db, "A"))[0]?.status).toBe("sent");
    expect((await listOutbox(db, "A"))[1]?.status).toBe("pending");
    await dispatcher.tick();
    await dispatcher.idle();
    expect((await listOutbox(db, "A"))[1]?.status).toBe("sent");
  });

  test("a claim error does not stop later delivery", async () => {
    const clock = new FakeClock(5_000);
    const { db: real, close: closeReal } = await tempStore();
    let fail = true;
    const failing = (q: Q): Q => ({
      ...q,
      all: (query) => {
        if (fail && is(query, PgUpdateBase) && query.toSQL().sql.includes('"attempts" + 1')) {
          fail = false;
          throw new Error("claim failed: database is locked");
        }
        return q.all(query);
      },
    });
    const db = new Proxy(real, {
      get(target, property) {
        if (property === "run" || property === "transaction")
          return (body: (q: Q) => Steps<unknown>) => target[property]((q) => body(failing(q)));
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const lines: string[] = [];
    const restore = setJournalSink((line) => lines.push(line));
    const dispatcher = new OutboxDispatcher(db, clock);
    await enqueueOutbox(real, {
      target: "linear",
      op: "activity",
      orderingKey: "ses",
      idempotencyKey: "once",
      payload: { text: "hi" },
      now: clock.now(),
    });
    const seen: number[] = [];
    dispatcher.setHandler((message) => {
      seen.push(message.id);
    });
    const controller = new AbortController();
    let steps = 0;
    try {
      await dispatcher.run(controller.signal, async () => {
        steps += 1;
        if (seen.length > 0 || steps > 3) controller.abort();
      });
      expect(seen).toHaveLength(1);
      expect((await listOutbox(real))[0]?.status).toBe("sent");
      expect(
        lines.some((line) => line.includes("dispatcher.run.tick") && line.includes("claim failed")),
      ).toBe(true);
    } finally {
      restore();
      await closeReal();
    }
  });
});
