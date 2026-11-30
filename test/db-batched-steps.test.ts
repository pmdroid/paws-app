import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { JOB_KIND } from "../src/core";
import {
  advanceOutboxSessionSteps,
  enqueueOutbox,
  extendStalledRunnerWorkSteps,
  linearOutboxKeyedSteps,
  listWorkItemEventRowsForItemsSteps,
  markHandoffsCarriedSteps,
  OutboxDispatcher,
  postgresDb,
  reviewerFaultHoldsSteps,
  type Db,
  type HeldHandoff,
  type Q,
} from "../src/db";
import { pgliteDb, sqlRun, tempStore } from "./pglite";
import { insertWorkItem, seed, withoutForeignKeys } from "./pglite-fixtures";
import { queriesDuring } from "./query-log";
import { waitFor } from "./wait-for";

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

async function store(): Promise<Db> {
  const { db, close } = await tempStore();
  open.push(close);
  return db;
}

async function statements(db: Db, read: () => Promise<unknown>): Promise<number> {
  return (await queriesDuring(db, read)).length;
}

function insertJob(
  db: Db,
  payload: unknown,
  status = "pending",
  queue: string = JOB_KIND.reverify,
) {
  return db.run(function* (q) {
    const row = yield* q.one(
      q.orm
        .insert(q.t.job)
        .values({ queue, payload, status, lastError: "time_limit", runAt: 0, createdAt: 0 })
        .returning({ id: q.t.job.id }),
    );
    return row!.id;
  });
}

test("event history reads at most the limit of rows per item", async () => {
  const db = await store();
  await insertWorkItem(db, "a");
  await insertWorkItem(db, "b");
  await seed(
    db,
    ...["a", "b"].flatMap((itemId) =>
      [1, 2, 3, 4, 5].map(
        (version) => (q: Q) =>
          q.orm.insert(q.t.workItemEvent).values({
            itemId,
            version,
            at: version,
            fromState: "queued",
            toState: "running",
            event: "start",
            kind: "transition",
          }),
      ),
    ),
  );
  let fetched = 0;
  const history = await db.run((q) =>
    listWorkItemEventRowsForItemsSteps(
      {
        ...q,
        *all<R>(query: PromiseLike<R[]>) {
          const rows = yield* q.all(query);
          fetched += rows.length;
          return rows;
        },
      },
      ["a", "b", "none"],
      2,
    ),
  );
  expect([...history.keys()]).toEqual(["a", "b"]);
  expect(history.get("a")!.map((row) => row.version)).toEqual([4, 5]);
  expect(history.get("b")!.map((row) => row.version)).toEqual([4, 5]);
  expect(fetched).toBe(4);
});

test("reviewer fault holds read their items in a fixed number of statements", async () => {
  const counts: number[] = [];
  for (const size of [1, 4]) {
    const db = await store();
    const ids = Array.from({ length: size }, (_, index) => `item-${index}`).reverse();
    for (const id of ids) {
      await insertWorkItem(db, id);
      await insertJob(db, { itemId: id, reviewerFault: "codex" });
    }
    await insertJob(db, { itemId: "missing", reviewerFault: "codex" });
    let holds: string[] = [];
    counts.push(
      await statements(db, async () => {
        holds = (await db.run((q) => reviewerFaultHoldsSteps(q, "codex"))).map((item) => item.id);
      }),
    );
    expect(holds).toEqual(ids);
  }
  expect(counts[1]).toBe(counts[0]!);
});

test("carried handoffs are marked in one statement", async () => {
  const db = await store();
  const held: HeldHandoff[] = [];
  for (const handoff of ["one", "two", "three"])
    held.push({
      jobId: await insertJob(db, { itemId: "a", handoff }, "cancelled", JOB_KIND.resume),
      handoff,
    });
  const other = await insertJob(db, { itemId: "a", handoff: "four" }, "cancelled", JOB_KIND.resume);
  expect(await statements(db, () => db.run((q) => markHandoffsCarriedSteps(q, held)))).toBe(1);
  expect(await statements(db, () => db.run((q) => markHandoffsCarriedSteps(q, [])))).toBe(0);
  const errors = await db.run((q) =>
    q.all(q.orm.select({ id: q.t.job.id, lastError: q.t.job.lastError }).from(q.t.job)),
  );
  expect(new Map(errors.map((row) => [row.id, row.lastError]))).toEqual(
    new Map([
      ...held.map((entry) => [entry.jobId, "time_limit_carried"] as const),
      [other, "time_limit"],
    ]),
  );
});

test("a stall extends every live lease, command and grant in a fixed number of statements", async () => {
  const startedAt = 1_000_000;
  const counts: number[] = [];
  for (const size of [1, 4]) {
    const db = await store();
    await withoutForeignKeys(db);
    const runs = Array.from({ length: size }, (_, index) => `run-${index}`);
    await seed(
      db,
      ...runs.flatMap((runId, index) => [
        (q: Q) =>
          q.orm.insert(q.t.runnerWork).values({
            runId,
            runnerId: "runner-1",
            workspaceId: "ws-1",
            generation: 2,
            runnerFence: 0,
            commandId: `cmd-${runId}`,
            leaseUntil: startedAt + 10 * index,
          }),
        (q: Q) =>
          q.orm.insert(q.t.runnerCommand).values({
            id: `cmd-${runId}`,
            runnerId: "runner-1",
            runId,
            generation: 2,
            kind: "run",
            envelope: {},
            expiresAt: startedAt + 5,
          }),
        (q: Q) =>
          q.orm.insert(q.t.runnerWorkGrant).values([
            { tokenHash: `live-${runId}`, runId, generation: 2, expiresAt: startedAt + 5 },
            { tokenHash: `old-${runId}`, runId, generation: 1, expiresAt: startedAt + 5 },
          ]),
      ]),
      (q) =>
        q.orm.insert(q.t.runnerWork).values({
          runId: "ended",
          runnerId: "runner-1",
          workspaceId: "ws-1",
          generation: 1,
          runnerFence: 0,
          commandId: "cmd-ended",
          leaseUntil: startedAt,
          endedAt: startedAt,
        }),
    );
    counts.push(
      await statements(db, () =>
        db.transaction((q) => extendStalledRunnerWorkSteps(q, startedAt, 100)),
      ),
    );
    const leases = await db.run((q) =>
      q.all(
        q.orm
          .select({ runId: q.t.runnerWork.runId, until: q.t.runnerWork.leaseUntil })
          .from(q.t.runnerWork),
      ),
    );
    expect(new Map(leases.map((row) => [row.runId, row.until]))).toEqual(
      new Map([
        ...runs.map((runId, index) => [runId, startedAt + 10 * index + 100] as const),
        ["ended", startedAt],
      ]),
    );
    const commands = await db.run((q) =>
      q.all(q.orm.select({ expiresAt: q.t.runnerCommand.expiresAt }).from(q.t.runnerCommand)),
    );
    expect(commands.map((row) => row.expiresAt)).toEqual(runs.map(() => startedAt + 105));
    const grants = await db.run((q) =>
      q.all(
        q.orm
          .select({ expiresAt: q.t.runnerWorkGrant.expiresAt })
          .from(q.t.runnerWorkGrant)
          .where(eq(q.t.runnerWorkGrant.generation, 1)),
      ),
    );
    expect(grants.map((row) => row.expiresAt)).toEqual(runs.map(() => startedAt + 5));
    const live = await db.run((q) =>
      q.all(
        q.orm
          .select({ expiresAt: q.t.runnerWorkGrant.expiresAt })
          .from(q.t.runnerWorkGrant)
          .where(eq(q.t.runnerWorkGrant.generation, 2)),
      ),
    );
    expect(live.map((row) => row.expiresAt)).toEqual(runs.map(() => startedAt + 105));
  }
  expect(counts[1]).toBe(counts[0]!);
});

test("a claim checks every delivery in flight in one statement and aborts only fenced ones", async () => {
  const clock = { now: () => 1_000, mono: () => 0 };
  const counts: number[] = [];
  for (const size of [1, 4]) {
    const db = await store();
    const sessions = Array.from({ length: size }, (_, index) => `ses-${index}`);
    for (const session of sessions)
      await enqueueOutbox(db, {
        target: "linear",
        op: "activity",
        orderingKey: session,
        idempotencyKey: `activity:${session}`,
        payload: { kind: "thought", body: session },
        now: 0,
      });
    const release = Promise.withResolvers<void>();
    const aborted = new Set<string>();
    const started = new Set<string>();
    const dispatcher = new OutboxDispatcher(db, clock);
    dispatcher.setHandler(async (row, { signal }) => {
      started.add(row.orderingKey!);
      signal.addEventListener("abort", () => aborted.add(row.orderingKey!), { once: true });
      await release.promise;
    });
    expect((await dispatcher.tick()).length).toBe(size);
    await waitFor(() => started.size === size);
    await db.transaction((q) => advanceOutboxSessionSteps(q, "linear", "ses-0", { now: 1 }));
    counts.push(await statements(db, () => dispatcher.tick()));
    expect([...aborted]).toEqual(["ses-0"]);
    release.resolve();
    await dispatcher.idle();
  }
  expect(counts[1]).toBe(counts[0]!);
});

test("a keyed Linear outbox lookup reads the idempotency key index", async () => {
  const pg = await pgliteDb();
  open.push(() => pg.$client.close());
  const db = postgresDb(pg);
  await sqlRun(
    db,
    `INSERT INTO outbox (target, op, idempotency_key, payload, created_at)
     SELECT 'linear', 'activity', 'activity:' || n, '{}'::jsonb, 0 FROM generate_series(1, 2000) n`,
  );
  await sqlRun(db, "ANALYZE outbox");
  await enqueueOutbox(db, { target: "linear", op: "activity", idempotencyKey: "a_b%c:1", now: 0 });
  let statement = { sql: "", params: [] as unknown[] };
  const keyed = (prefix: string) =>
    db.run((q) =>
      linearOutboxKeyedSteps(
        {
          ...q,
          *one<R>(query: PromiseLike<R[]>) {
            statement = (query as unknown as { toSQL(): typeof statement }).toSQL();
            return yield* q.one(query);
          },
        },
        prefix,
      ),
    );
  expect(await keyed("a_b%c:")).toBe(true);
  expect(await keyed("aXb%c:")).toBe(false);
  expect(await keyed("a_bXc:")).toBe(false);
  const plan = await pg.$client.query<Record<string, string>>(
    `EXPLAIN ${statement.sql}`,
    statement.params,
  );
  expect(plan.rows.map((row) => Object.values(row)[0]).join("\n")).toContain(
    "Index Cond: ((idempotency_key >=",
  );
});
