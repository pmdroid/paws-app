import { afterEach, expect, test } from "bun:test";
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
} from "../src/db";
import { pgliteDb, sqlRows, sqlRun, tempStore } from "./pglite";
import { insertWorkItem, withoutForeignKeys } from "./pglite-fixtures";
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
  await sqlRun(
    db,
    `INSERT INTO work_item_event (item_id, version, at, from_state, to_state, event, kind)
     SELECT i, v, v, 'queued', 'running', 'start', 'transition'
     FROM unnest(ARRAY['a', 'b']) i, generate_series(1, 5) v`,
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
  await insertJob(db, { itemId: "a", handoff: "four" }, "cancelled", JOB_KIND.resume);
  expect(await statements(db, () => db.run((q) => markHandoffsCarriedSteps(q, held)))).toBe(1);
  expect(await statements(db, () => db.run((q) => markHandoffsCarriedSteps(q, [])))).toBe(0);
  const errors = await sqlRows<{ last_error: string }>(
    db,
    "SELECT last_error FROM job ORDER BY id",
  );
  expect(errors.map((row) => row.last_error)).toEqual([
    ...held.map(() => "time_limit_carried"),
    "time_limit",
  ]);
});

test("a stall extends every live lease, command and grant of its own runs in a fixed number of statements", async () => {
  const counts: number[] = [];
  for (const size of [1, 4]) {
    const db = await store();
    await withoutForeignKeys(db);
    const live = `FROM generate_series(1, ${size}) n`;
    await sqlRun(
      db,
      `INSERT INTO runner_work (run_id, runner_id, workspace_id, generation, runner_fence, command_id, lease_until, ended_at)
       SELECT 'run-' || n, 'r', 'w', 2, 0, 'cmd-' || n, 1000 + 10 * n, NULL ${live}
       UNION ALL SELECT 'run-0', 'r', 'w', 1, 0, 'cmd-0', 1000, 1000
       UNION ALL SELECT 'run-x', 'r', 'w', 2, 0, 'cmd-x', 1050, NULL`,
    );
    await sqlRun(
      db,
      `INSERT INTO run (id, item_id, kind, agent, status, created_at, updated_at, owner_instance)
       SELECT 'run-' || n, 'item', 'implement', 'claude', 'active', 0, 0, 'self'
       FROM generate_series(0, ${size}) n
       UNION ALL SELECT 'run-x', 'item', 'implement', 'claude', 'active', 0, 0, 'other'`,
    );
    await sqlRun(
      db,
      `INSERT INTO runner_command (id, runner_id, run_id, kind, envelope, expires_at)
       SELECT 'cmd-' || n, 'r', 'run-' || n, 'run', '{}'::jsonb, 1005 FROM generate_series(0, ${size}) n
       UNION ALL SELECT 'cmd-x', 'r', 'run-x', 'run', '{}'::jsonb, 1005`,
    );
    await sqlRun(
      db,
      `INSERT INTO runner_work_grant (token_hash, run_id, generation, expires_at)
       SELECT g || '-' || n, 'run-' || n, g, 1005 ${live}, generate_series(1, 2) g
       UNION ALL SELECT '2-x', 'run-x', 2, 1005`,
    );
    counts.push(
      await statements(db, () =>
        db.transaction((q) => extendStalledRunnerWorkSteps(q, 1000, 100, "self")),
      ),
    );
    const read = (query: string) =>
      sqlRows<{ id: string; at: number }>(db, `${query} ORDER BY id`).then((rows) =>
        rows.map((row) => `${row.id}=${row.at}`),
      );
    const runs = Array.from({ length: size }, (_, index) => index + 1);
    expect(await read("SELECT run_id id, lease_until::int at FROM runner_work")).toEqual([
      "run-0=1000",
      ...runs.map((n) => `run-${n}=${1100 + 10 * n}`),
      "run-x=1050",
    ]);
    expect(await read("SELECT id, expires_at::int at FROM runner_command")).toEqual([
      "cmd-0=1005",
      ...runs.map((n) => `cmd-${n}=1105`),
      "cmd-x=1005",
    ]);
    expect(await read("SELECT token_hash id, expires_at::int at FROM runner_work_grant")).toEqual([
      ...runs.map((n) => `1-${n}=1005`),
      ...runs.map((n) => `2-${n}=1105`),
      "2-x=1005",
    ]);
  }
  expect(counts[1]).toBe(counts[0]!);
});

test("a claim checks every delivery in flight in one statement and aborts only fenced ones", async () => {
  const clock = { now: () => 1_000, mono: () => 0 };
  const counts: number[] = [];
  for (const size of [1, 4]) {
    const db = await store();
    const sessions = Array.from({ length: size }, (_, index) => `ses-${index}`);
    const base = { target: "linear", op: "activity", now: 0 } as const;
    for (const key of sessions)
      await enqueueOutbox(db, { ...base, orderingKey: key, idempotencyKey: key });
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
