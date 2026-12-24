import { expect, test } from "bun:test";
import { type Db, listItemHolds } from "../src/db";
import { createAdmission, dispatch } from "../src/scheduler";
import { workspaceDispatchPg } from "./fake-workspace";
import { tempStore } from "./pglite";
import { queriesDuring } from "./query-log";

const NOW = 10_000;

async function admitted(count: number): Promise<{ db: Db; close(): Promise<void> }> {
  const store = await tempStore();
  const { db } = store;
  const queued = (id: string, now: number, delegationId = `epic-${id}`) => ({
    id,
    delegationId,
    linearIssueId: `lin-item-${id}`,
    linearIdentifier: id,
    title: "Work item",
    branchName: `paws/${id}`,
    createdAt: now,
    state: "queued" as const,
    position: 0,
    sessionKey: "session",
  });
  const items = [
    ...Array.from({ length: count }, (_, index) => queued(`item-${index}`, index)),
    queued("later", count, "epic-pair"),
    queued("first", count + 1, "epic-pair"),
  ];
  await db.transaction(function* (q) {
    yield* q.exec(q.orm.insert(q.t.workItem).values(items));
    yield* q.exec(
      q.orm.insert(q.t.workDependency).values({
        blockerKind: "linear",
        blockerRef: "lin-item-first",
        blockedKind: "linear",
        blockedRef: "lin-item-later",
      }),
    );
  });
  await workspaceDispatchPg(db, { now: NOW });
  return store;
}

async function pass(db: Db, now: number) {
  const started = performance.now();
  const statements = await queriesDuring(db, () =>
    dispatch(db, { admission: createAdmission({ db }), now }),
  );
  return { statements: statements.length, ms: performance.now() - started };
}

test("a repeat admission pass reads readiness inputs in a fixed number of statements", async () => {
  const counts: Record<number, { statements: number; ms: number }> = {};
  for (const size of [10, 100, 300]) {
    const { db, close } = await admitted(size);
    try {
      await pass(db, NOW + 1);
      counts[size] = await pass(db, NOW + 2);
      expect(await listItemHolds(db)).toEqual([
        { itemId: "later", reason: "blocked", blockers: ["first"] },
      ]);
    } finally {
      await close();
    }
  }
  console.log(JSON.stringify(counts));
  expect(counts[300]!.statements).toBe(counts[10]!.statements);
}, 120_000);
