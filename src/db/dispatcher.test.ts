import { afterEach, expect, test } from "bun:test";
import { DEFAULT_LEASE_MS, FakeClock } from "../core";
import {
  OUTBOX_IDLE_CLAIM_MS,
  OutboxDispatcher,
  enqueueOutbox,
  enqueueOutboxOnce,
  listOutbox,
  setJournalSink,
  type Db,
} from "./index";
import { tempStore } from "../../test/pglite";
import { waitFor } from "../../test/wait-for";

const closes: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(closes.splice(0).map((close) => close()));
});

async function running() {
  const clock = new FakeClock(5_000);
  const { db, close } = await tempStore();
  closes.push(close);
  const dispatcher = new OutboxDispatcher(db, clock, { backoffBaseMs: 1_000 });
  const tick = dispatcher.tick.bind(dispatcher);
  let claims = 0;
  dispatcher.tick = () => {
    claims += 1;
    return tick();
  };
  const sleeps: number[] = [];
  let elapse: (() => void) | null = null;
  const sleeper = (ms: number, signal?: AbortSignal) =>
    new Promise<void>((resolve) => {
      sleeps.push(ms);
      const done = () => {
        elapse = null;
        resolve();
      };
      elapse = () => {
        clock.advance(ms);
        done();
      };
      signal?.addEventListener("abort", done, { once: true });
    });
  const controller = new AbortController();
  const seen: number[] = [];
  let fail = 0;
  dispatcher.setHandler(() => {
    seen.push(clock.now());
    if (fail-- > 0) throw new Error("try again");
  });
  const asleep = () => elapse !== null;
  const task = dispatcher.run(controller.signal, sleeper);
  const settled = async () => {
    for (let i = 0; i < 1_000 && !asleep(); i++) await Bun.sleep(1);
    await dispatcher.idle();
    for (let i = 0; i < 1_000 && !asleep(); i++) await Bun.sleep(1);
  };
  closes.unshift(() => (controller.abort(), task));
  await settled();
  const failNext = () => (fail = 1);
  return {
    clock,
    db,
    seen,
    sleeps,
    settled,
    failNext,
    claims: () => claims,
    elapse: () => elapse?.(),
  };
}

const row = (key: string, now: number) => ({
  ...{ target: "linear" as const, op: "activity", orderingKey: `ses-${key}` },
  ...{ idempotencyKey: key, payload: { text: key }, now },
});

test("an enqueue is delivered without waiting for the idle poll", async () => {
  const { clock, db, seen, sleeps, settled } = await running();
  expect(sleeps).toEqual([OUTBOX_IDLE_CLAIM_MS]);
  for (let i = 0; i < 6; i++) {
    await (i % 2 ? enqueueOutboxOnce : enqueueOutbox)(db, row(`k${i}`, clock.now()));
    await waitFor(() => seen.length > i, { what: `delivery of k${i}`, observe: () => seen });
    await settled();
  }
  expect(seen).toEqual(Array(6).fill(5_000));
  expect(clock.now()).toBe(5_000);
  expect(sleeps.length).toBeGreaterThan(6);
  expect(sleeps.every((ms) => ms === OUTBOX_IDLE_CLAIM_MS)).toBe(true);
});

test("with nothing queued it claims at most once per idle poll", async () => {
  const { claims, elapse, settled, sleeps } = await running();
  for (let i = 0; i < 4; i++) {
    elapse();
    await settled();
  }
  expect(claims()).toBe(5);
  expect(sleeps).toEqual(Array(5).fill(OUTBOX_IDLE_CLAIM_MS));
});

test("a retry is picked up at its retry time", async () => {
  const { clock, db, seen, sleeps, settled, failNext, elapse } = await running();
  failNext();
  await enqueueOutbox(db, row("a", clock.now()));
  await settled();
  expect(seen).toEqual([5_000]);
  expect(sleeps.at(-1)).toBe(1_000);
  elapse();
  await settled();
  expect(seen).toEqual([5_000, 6_000]);
});

async function flaky() {
  const clock = new FakeClock(5_000);
  const { db: real, close } = await tempStore();
  closes.push(close);
  let skip = 0;
  let fail = 0;
  let down = false;
  const failing = <T>(call: () => Promise<T>): Promise<T> => {
    if (skip > 0) skip -= 1;
    else if (fail > 0) {
      fail -= 1;
      return Promise.reject(new Error("connection reset"));
    }
    return call();
  };
  const db: Db = {
    ...real,
    run: (body) => failing(() => real.run(body)),
    transaction: (body) =>
      down ? Promise.reject(new Error("connection reset")) : failing(() => real.transaction(body)),
  };
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  closes.unshift(async () => restore());
  const dispatcher = new OutboxDispatcher(db, clock, { backoffBaseMs: 1_000 });
  const sent: string[] = [];
  let onSend: (key: string) => void = () => undefined;
  dispatcher.setHandler((message) => {
    sent.push(message.idempotencyKey);
    onSend(message.idempotencyKey);
  });
  const drain = async () => {
    await dispatcher.tick().catch(() => []);
    await dispatcher.idle();
  };
  return {
    ...{ clock, real, dispatcher, sent, lines, drain },
    failAfter: (calls: number) => ((skip = calls), (fail = 1)),
    transactionsDown: (value: boolean) => (down = value),
    onSend: (hook: (key: string) => void) => (onSend = hook),
  };
}

test("a running dispatcher completes a delivered effect whose completion failed, without sending it again", async () => {
  const { clock, real, sent, lines, drain, failAfter, onSend } = await flaky();
  onSend(() => failAfter(0));
  await enqueueOutbox(real, row("a", clock.now()));
  await drain();
  onSend(() => undefined);
  await drain();
  clock.advance(60_000);
  await drain();
  expect(sent).toEqual(["a"]);
  expect((await listOutbox(real))[0]?.status).toBe("sent");
  expect(lines.join("\n")).toContain("dispatcher.deliver.settle");
});

test("a failed retry record does not wedge the session's ordering key", async () => {
  const { clock, real, sent, drain, failAfter, onSend } = await flaky();
  onSend((key) => {
    if (key !== "a" || sent.length > 1) return;
    failAfter(0);
    throw new Error("try again");
  });
  await enqueueOutbox(real, row("a", clock.now()));
  await drain();
  await drain();
  expect((await listOutbox(real))[0]).toMatchObject({ status: "pending", lockedBy: null });
  await enqueueOutbox(real, { ...row("b", clock.now()), orderingKey: "ses-a" });
  clock.advance(1_000);
  await drain();
  await drain();
  expect(sent).toEqual(["a", "a", "b"]);
});

test("a failed lease release does not wedge the session's ordering key", async () => {
  const { clock, real, sent, lines, drain, failAfter, onSend } = await flaky();
  onSend((key) => {
    if (key !== "a" || sent.length > 1) return;
    failAfter(1);
    throw new Error("try again");
  });
  await enqueueOutbox(real, row("a", clock.now()));
  await enqueueOutbox(real, { ...row("b", clock.now()), orderingKey: "ses-a" });
  await drain();
  expect(lines.join("\n")).toContain("dispatcher.deliver.settle");
  await drain();
  clock.advance(1_000);
  await drain();
  await drain();
  expect(sent).toEqual(["a", "a", "b"]);
  expect((await listOutbox(real)).map((entry) => entry.status)).toEqual(["sent", "sent"]);
});

test("a delivered effect keeps its lease while its completion keeps failing", async () => {
  const { clock, real, sent, drain, onSend, transactionsDown } = await flaky();
  onSend(() => transactionsDown(true));
  await enqueueOutbox(real, row("a", clock.now()));
  await drain();
  const other = new OutboxDispatcher(real, clock, { workerId: "other" });
  other.setHandler((message) => {
    sent.push(message.idempotencyKey);
  });
  for (let i = 0; i < 12; i++) {
    clock.advance(5_000);
    await drain();
    await other.tick();
    await other.idle();
  }
  expect(sent).toEqual(["a"]);
  transactionsDown(false);
  await drain();
  expect((await listOutbox(real))[0]?.status).toBe("sent");
  expect(sent).toEqual(["a"]);
});

test("a pending settlement is completed when the dispatcher stops", async () => {
  const { clock, real, dispatcher, drain, failAfter, onSend } = await flaky();
  onSend(() => failAfter(0));
  await enqueueOutbox(real, row("a", clock.now()));
  await drain();
  expect((await listOutbox(real))[0]?.status).toBe("pending");
  const controller = new AbortController();
  controller.abort();
  await dispatcher.run(controller.signal);
  expect((await listOutbox(real))[0]).toMatchObject({ status: "sent", lockedBy: null });
});

test("after a crash with a completion pending, delivery stays at-least-once as on main", async () => {
  const { clock, real, sent, drain, failAfter, onSend } = await flaky();
  onSend(() => failAfter(0));
  await enqueueOutbox(real, row("a", clock.now()));
  await drain();
  const other = new OutboxDispatcher(real, clock, { workerId: "other" });
  other.setHandler((message) => {
    sent.push(message.idempotencyKey);
  });
  clock.advance(DEFAULT_LEASE_MS + 1);
  await other.tick();
  await other.idle();
  expect(sent).toEqual(["a", "a"]);
  expect((await listOutbox(real))[0]).toMatchObject({ status: "sent", lockedBy: null });
});
