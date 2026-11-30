import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { FakeClock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  beginImplementRun,
  getRun,
  getWorkItem,
  insertQueuedItem,
  type Db,
  type WorkItemRecord,
} from "../src/db";
import { Orchestrator } from "../src/loop";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

type RunCheckout = { agent: string[]; checks: string[] };

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

function countingTransactions(db: Db): { store: Db; transactions: () => number } {
  let transactions = 0;
  const store = new Proxy(db, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (key !== "transaction") return value.bind(target);
      return (...args: unknown[]) => {
        transactions += 1;
        return value.apply(target, args);
      };
    },
  });
  return { store, transactions: () => transactions };
}

async function started() {
  const root = mkdtempSync(join(tmpdir(), "paws-run-checkout-"));
  const { db, close } = await tempStore();
  const clock = new FakeClock(1_000);
  const counted = countingTransactions(db);
  const orchestrator = new Orchestrator({
    store: counted.store,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    clock,
    pawsRoot: root,
  });
  cleanups.push(async () => {
    await orchestrator.shutdown();
    await close();
    rmSync(root, { recursive: true, force: true });
  });
  await insertQueuedItem(db, { id: "task", sessionKey: "session", now: 1_000 });
  await beginImplementRun(db, "task", 1_000);
  const item = (await getWorkItem(db, "task"))!;
  const runCheckout = (current: WorkItemRecord) =>
    (
      orchestrator as unknown as { runCheckout(item: WorkItemRecord): Promise<RunCheckout> }
    ).runCheckout(current);
  return { db, item, runId: item.currentRunId!, runCheckout, transactions: counted.transactions };
}

test("a run reads its checkout without a transaction and stores nothing", async () => {
  const { db, item, runId, runCheckout, transactions } = await started();
  const before = (await getRun(db, runId))!.checkpoint;
  for (let call = 0; call < 5; call++)
    expect(await runCheckout(item)).toEqual({ agent: [], checks: [] });
  expect(transactions()).toBe(0);
  const checkpoint = (await getRun(db, runId))!.checkpoint;
  expect(checkpoint).toEqual(before);
  expect(checkpoint ?? {}).not.toHaveProperty("checkout");
});

test("a legacy run keeps the checkout it stored", async () => {
  const { db, item, runId, runCheckout } = await started();
  const stored = { agent: ["secrets/"], checks: ["fixtures/large/"] };
  await seed(db, (q) =>
    q.orm
      .update(q.t.run)
      .set({ checkpoint: { phase: "running", checkout: stored } })
      .where(eq(q.t.run.id, runId)),
  );
  expect(await runCheckout(item)).toEqual(stored);
});
