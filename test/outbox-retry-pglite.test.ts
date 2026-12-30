import { IssueSourceRateLimit } from "../src/plugins/api";
import { afterEach, expect, test } from "bun:test";
import {
  claimOutboxHeadsSteps,
  enqueueOutboxSteps,
  getOutboxSteps,
  readSetting,
  retryOutboxSteps,
  type Db,
  type NewOutbox,
  type OutboxRow,
} from "../src/db";
import { describePglite, type PgliteTestDb } from "./pglite-fixtures";

const handles: PgliteTestDb[] = [];
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close();
});

async function connect(open: () => Promise<PgliteTestDb>): Promise<Db> {
  const handle = await open();
  handles.push(handle);
  return handle.db;
}

function enqueue(db: Db, row: Partial<NewOutbox> & { idempotencyKey: string }) {
  return db.transaction((q) =>
    enqueueOutboxSteps(q, { target: "github", op: "comment", now: 0, ...row }),
  );
}

async function claimOne(db: Db, now: number): Promise<OutboxRow> {
  const [row] = await db.run((q) => claimOutboxHeadsSteps(q, { now, workerId: "w" }));
  return row!;
}

function rateLimit(retryAfterMs: number): Error {
  return new IssueSourceRateLimit(retryAfterMs, "slow down");
}

describePglite((open) => {
  test("a dead GitHub notice leaves the next notice on that pull request claimable", async () => {
    const db = await connect(open);
    const first = await enqueue(db, {
      orderingKey: "pr:1",
      idempotencyKey: "first",
      maxAttempts: 1,
    });
    const second = await enqueue(db, { orderingKey: "pr:1", idempotencyKey: "second" });
    const row = await claimOne(db, 0);
    expect(row.id).toBe(first);
    await db.transaction((q) => retryOutboxSteps(q, row, new Error("Rejected"), { now: 10 }));
    expect(await claimOne(db, 10)).toMatchObject({ id: second });
    expect(await db.run((q) => getOutboxSteps(q, first))).toMatchObject({ status: "dead" });
  });
  test("a failed delivery backs off, and a spent one goes dead", async () => {
    const db = await connect(open);
    const id = await enqueue(db, { idempotencyKey: "a", maxAttempts: 2 });
    const first = await claimOne(db, 0);
    await db.transaction((q) => retryOutboxSteps(q, first, new Error("boom"), { now: 10 }));
    const pending = (await db.run((q) => getOutboxSteps(q, id)))!;
    expect(pending).toMatchObject({ status: "pending", error: "boom", lockedBy: null });
    expect(pending.notBefore).toBeGreaterThan(10);
    expect(pending.maxAttempts).toBe(2);

    const second = await claimOne(db, pending.notBefore);
    await db.transaction((q) =>
      retryOutboxSteps(q, second, new Error("again"), { now: pending.notBefore }),
    );
    expect(await db.run((q) => getOutboxSteps(q, id))).toMatchObject({
      status: "dead",
      error: "again",
      notBefore: pending.notBefore,
    });
  });

  test("a rate limit keeps the row pending, adds an attempt and holds every Linear row back", async () => {
    const db = await connect(open);
    const id = await enqueue(db, {
      target: "linear",
      op: "activity",
      idempotencyKey: "a",
      maxAttempts: 1,
      payload: { kind: "response", body: "done" },
    });
    const row = await claimOne(db, 0);
    await db.transaction((q) => retryOutboxSteps(q, row, rateLimit(5_000), { now: 100 }));
    expect(await db.run((q) => getOutboxSteps(q, id))).toMatchObject({
      status: "pending",
      maxAttempts: 2,
      notBefore: 5_100,
      error: "slow down",
    });
    expect(await readSetting(db, "linear_outbox_not_before")).toBe("5100");
    await enqueue(db, {
      target: "linear",
      op: "activity",
      idempotencyKey: "b",
      orderingKey: "other",
      payload: { kind: "response", body: "later" },
    });
    expect(await db.run((q) => claimOutboxHeadsSteps(q, { now: 5_099, workerId: "w" }))).toEqual(
      [],
    );

    const again = await claimOne(db, 5_100);
    await db.transaction((q) => retryOutboxSteps(q, again, rateLimit(10), { now: 5_100 }));
    expect(await readSetting(db, "linear_outbox_not_before")).toBe("5110");
  });
});
