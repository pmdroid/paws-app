import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  applyWorkItemEvent,
  beginImplementRun,
  enqueueOutbox,
  insertQueuedItem,
  type Db,
} from "../../../db";
import { createLiveStatusProvider } from "./provider";
import { seed } from "../../../../test/pglite-fixtures";
import { queriesDuring } from "../../../../test/query-log";
import { tempStore } from "../../../../test/pglite";

const NOW = 1_700_000_000_000;

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

async function database() {
  const { db, close } = await tempStore();
  open.push(close);
  return db;
}

function counted(db: Db): { db: Db; calls: () => number } {
  let calls = 0;
  const proxy = new Proxy(db, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (key !== "run" && key !== "transaction") return value.bind(target);
      return (...args: unknown[]) => {
        calls += 1;
        return value.apply(target, args);
      };
    },
  });
  return { db: proxy, calls: () => calls };
}

async function asking(db: Db, id: string): Promise<void> {
  await insertQueuedItem(db, { id, title: `Task ${id}`, sessionKey: `s-${id}`, now: NOW - 10_000 });
  const { run } = await beginImplementRun(db, id, NOW - 9_000);
  await applyWorkItemEvent(db, id, "blocking_question");
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.question).values({
        id: `q-${id}`,
        itemId: id,
        sessionId: `s-${id}`,
        kind: "agent",
        body: `Which way for ${id}?`,
        options: ["Left", "Right"],
        status: "open",
        createdAt: NOW - 8_000,
      }),
    (q) =>
      q.orm.insert(q.t.evidence).values({
        id: `shot-${id}`,
        itemId: id,
        runId: run.id,
        checkId: "visual-proof",
        attempt: 1,
        sizeBytes: 4,
        headCommit: "a".repeat(40),
        mediaType: "image/png",
        sha256: "0".repeat(64),
        displayName: "shot.png",
        createdAt: NOW - 7_000,
      }),
  );
  await enqueueOutbox(db, {
    target: "linear",
    op: "activity",
    orderingKey: `s-${id}`,
    idempotencyKey: `activity-${id}`,
    payload: { sessionId: `s-${id}`, body: "Working" },
    now: NOW - 6_000,
  });
}

async function withItems(count: number): Promise<Db> {
  const db = await database();
  for (let index = 1; index <= count; index += 1) await asking(db, `ENG-${index}`);
  return db;
}

function provider(db: Db, sessionIds?: readonly string[]) {
  return createLiveStatusProvider(db, {
    now: () => new Date(NOW),
    env: {},
    ...(sessionIds === undefined ? {} : { sessionIds }),
  });
}

async function storeCalls(count: number, read: (db: Db) => Promise<unknown>): Promise<number> {
  const store = counted(await withItems(count));
  await read(store.db);
  return store.calls();
}

async function attempts(count: number): Promise<Db> {
  const db = await database();
  for (let index = 1; index <= count; index += 1) {
    const id = `item-${index}`;
    await insertQueuedItem(db, { id, sessionKey: `s-${id}`, now: NOW - 10_000 + index });
    const { run } = await beginImplementRun(db, id, NOW - 9_000 + index);
    await seed(
      db,
      (q) =>
        q.orm
          .update(q.t.workItem)
          .set({
            linearIdentifier: "ENG-1",
            linearIssueId: "lin-ENG-1",
            ...(index < count ? { state: "cancelled" } : {}),
          })
          .where(eq(q.t.workItem.id, id)),
      (q) =>
        q.orm.insert(q.t.ciRound).values({
          itemId: id,
          head: "b".repeat(40),
          runId: run.id,
          next: "agent",
          fix: 1,
          fixLimit: 3,
          checks: [],
          recordedAt: NOW - 8_000 + index,
        }),
      (q) =>
        q.orm.insert(q.t.outbox).values({
          target: "linear",
          op: "activity",
          idempotencyKey: `dead-${id}`,
          payload: { itemId: id },
          status: "dead",
          createdAt: NOW - 7_000 + index,
        }),
      (q) =>
        q.orm.insert(q.t.job).values({
          queue: "run.resume",
          payload: { itemId: id },
          runAt: NOW - 6_000 + index,
          status: "dead",
          createdAt: NOW - 6_000 + index,
        }),
    );
  }
  return db;
}

describe("reader-scoped live reads", () => {
  test("the evidence list reads the same store calls with 2 or 20 items", async () => {
    const read = (db: Db) => provider(db).evidence();
    expect((await read(await withItems(20))).evidence).toHaveLength(20);
    expect(await storeCalls(20, read)).toBe(await storeCalls(2, read));
  });

  test("one question reads the same store calls with 2 or 20 open questions", async () => {
    const read = async (db: Db) =>
      expect((await provider(db).question("q-ENG-1"))?.question.id).toBe("q-ENG-1");
    expect(await storeCalls(20, read)).toBe(await storeCalls(2, read));
  });

  test("the question list reads the same store calls with 2 or 20 open questions", async () => {
    const read = async (db: Db) => (await provider(db).questions()).questions;
    expect(await read(await withItems(20))).toHaveLength(20);
    expect(await storeCalls(20, read)).toBe(await storeCalls(2, read));
  });

  test("the overview reads the same store calls with 2 or 20 open questions", async () => {
    const read = async (db: Db) => (await provider(db).overview()).questions;
    expect(await read(await withItems(20))).toHaveLength(20);
    expect(await storeCalls(20, read)).toBe(await storeCalls(2, read));
  });

  test("an issue reads CI rounds and dead deliveries in the same queries for 2 or 20 attempts", async () => {
    const reads = async (count: number) => {
      const db = await attempts(count);
      let detail: Awaited<ReturnType<ReturnType<typeof provider>["issue"]>> = null;
      const queries = await queriesDuring(db, async () => {
        detail = await provider(db).issue("ENG-1");
      });
      expect(detail!.ciRounds).toHaveLength(count);
      expect(detail!.dead).toHaveLength(count * 2);
      return queries.filter(
        (query) =>
          /from "ci_round"/.test(query) ||
          /from "(outbox|job)" where \("(outbox|job)"\."status" = \$1/.test(query),
      ).length;
    };
    expect(await reads(20)).toBe(await reads(2));
  });

  test("questions, merge queue and evidence read only the reader's items and outbox rows", async () => {
    const db = await withItems(3);
    const live = provider(db, ["s-ENG-1"]);
    for (const read of [() => live.questions(), () => live.mergeQueue(), () => live.evidence()])
      for (const query of await queriesDuring(db, read)) {
        if (/from "work_item" where "work_item"\."state" in/.test(query))
          expect(query).toContain(`"work_item"."session_key" in`);
        if (/from "outbox"/.test(query)) expect(query).toContain(`"outbox"."ordering_key" in`);
      }
    expect((await live.questions()).questions.map((question) => question.id)).toEqual(["q-ENG-1"]);
    expect((await live.evidence()).evidence.map((entry) => entry.id)).toEqual(["shot-ENG-1"]);
  });

  test("the issue list reads event times once and builds no verdicts", async () => {
    const db = await withItems(2);
    const queries = await queriesDuring(db, () => provider(db).issues());
    expect(
      queries.filter((query) => /max\("at"\) from "work_item_event"/.test(query)),
    ).toHaveLength(1);
    /* Why: The status line counts the checks, for all items in one read and without their output. */
    const checks = queries.filter((query) => /from "closeout_progress"/.test(query));
    expect(checks).toHaveLength(1);
    expect(checks[0]).not.toContain('"steps"');
    expect(checks[0]).not.toContain('"output"');
  });
});
