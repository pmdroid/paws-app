import { afterEach, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import {
  runnerCheckpointPendingSteps,
  runnerOccupancySteps,
  type Db,
  type Q,
  type Steps,
} from "./index";
import { rows, tempStore } from "../../test/pglite";
import { seed, withoutForeignKeys } from "../../test/pglite-fixtures";
import { seedWork } from "../../test/runner-rows";

type Query = { toSQL(): { sql: string; params: unknown[] } };
const KINDS = ["run", "checkpoint", "cancel", "check"] as const;
let close: (() => Promise<void>) | undefined;

afterEach(async () => {
  await close?.();
  close = undefined;
});

async function plan(db: Db, steps: (q: Q) => Steps<unknown>) {
  let query: Query | undefined;
  await db.run((q) =>
    steps({
      ...q,
      one: (built) => {
        query = built as unknown as Query;
        return q.one(built);
      },
    }),
  );
  const { sql: text, params } = query!.toSQL();
  const explain = sql.join([
    sql.raw("EXPLAIN "),
    ...text
      .split(/\$(\d+)/)
      .map((part, index) => (index % 2 ? sql`${params[Number(part) - 1]}` : sql.raw(part))),
  ]);
  return (await rows<{ "QUERY PLAN": string }>(db, explain)).map((r) => r["QUERY PLAN"]).join("\n");
}

test("checkpoint and teardown lookups use runner_command_run_kind over 2,000 commands", async () => {
  const store = await tempStore();
  close = store.close;
  const { db } = store;
  await withoutForeignKeys(db);
  await seed(db, (q) =>
    q.orm.insert(q.t.runnerCommand).values(
      Array.from({ length: 2_000 }, (_, i) => ({
        id: `command-${i}`,
        runnerId: `runner-${i % 10}`,
        runId: `run-${i % 500}`,
        generation: 1 + (i % 3),
        kind: KINDS[i % KINDS.length]!,
        envelope: {},
        expiresAt: 1_000 + i,
        acknowledgedAt: i % 2 ? i : null,
      })),
    ),
  );
  await seedWork(db, "run-7", "runner-7", { endedAt: 1 });

  for (const text of [
    await plan(db, (q) => runnerCheckpointPendingSteps(q, "run-7", 0)),
    await plan(db, (q) => runnerOccupancySteps(q, "runner-7", 0)),
  ]) {
    expect(text).toContain("runner_command_run_kind");
    expect(text).not.toContain("Seq Scan on runner_command");
  }
}, 60_000);
