import { afterEach, describe, expect, test } from "bun:test";
import {
  advanceLinearSessionGeneration,
  beginImplementRun,
  enqueueOutbox,
  enterMergeQueue,
  getWorkItem,
  insertQueuedItem,
  listOutbox,
  type Db,
} from "../db";
import { eq } from "drizzle-orm";
import { askSteps } from "./operations";
import { seed } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

async function mergeQueueItem() {
  const { db, close } = await tempStore();
  open.push(close);
  await insertQueuedItem(db, { id: "item-a", sessionKey: "ses-a", now: 0 });
  await beginImplementRun(db, "item-a", 1_000);
  await enterMergeQueue(db, "item-a", { phase: "merge_queue", baseSha: "b", wipCommit: "h" });
  return db;
}

async function terminal(db: Db, idempotencyKey: string) {
  await enqueueOutbox(db, {
    target: "linear",
    op: "activity",
    orderingKey: "ses-a",
    idempotencyKey,
    payload: { itemId: "item-a", kind: "response", body: "Done." },
    now: 2_000,
  });
}

async function askBudgetSpent(db: Db) {
  const item = (await getWorkItem(db, "item-a"))!;
  const asked = await db.transaction((q) =>
    askSteps(
      q,
      { itemId: item.id, runId: item.currentRunId, sessionId: "ses-a", version: item.version },
      "ci-help",
      "CI failed and all 3 fix rounds are spent.",
      { reason: "budget_spent", now: 3_000 },
    ),
  );
  const rows = await listOutbox(db, "ses-a");
  return rows.find((row) => row.idempotencyKey === `question:${asked.question.id}`);
}

describe("a question asked after a terminal line in the same generation", () => {
  for (const key of ["pull-request-ready:item-a", "conversation:c-1:0"])
    test(`still reaches Linear after ${key.split(":")[0]}`, async () => {
      const db = await mergeQueueItem();
      await terminal(db, key);

      const row = await askBudgetSpent(db);

      expect(row).toMatchObject({ status: "pending", delivery: "ordered" });
    });

  test("is still dropped when the session is stopped", async () => {
    const db = await mergeQueueItem();
    await terminal(db, "pull-request-ready:item-a");
    await advanceLinearSessionGeneration(db, "ses-a", { stop: true, now: 2_500 });

    const row = await askBudgetSpent(db);

    expect(row?.status).toBe("dropped");
  });

  test("is still dropped when its generation is stale", async () => {
    const db = await mergeQueueItem();
    await advanceLinearSessionGeneration(db, "ses-a", { now: 2_500 });

    const id = await enqueueOutbox(db, {
      target: "linear",
      op: "elicitation",
      orderingKey: "ses-a",
      delivery: "ordered",
      generation: 0,
      idempotencyKey: "question:stale",
      payload: { id: "stale", sessionId: "ses-a", questionId: "stale", body: "Which?" },
      now: 3_000,
    });

    expect((await listOutbox(db, "ses-a")).find((row) => row.id === id)?.status).toBe("dropped");
  });

  test("a question without a delivery kind is not dropped by the terminal row", async () => {
    const db = await mergeQueueItem();
    await terminal(db, "pull-request-ready:item-a");

    const id = await enqueueOutbox(db, {
      target: "linear",
      op: "elicitation",
      orderingKey: "ses-a",
      idempotencyKey: "question:default",
      payload: { id: "default", sessionId: "ses-a", questionId: "default", body: "Which?" },
      now: 3_000,
    });

    expect((await listOutbox(db, "ses-a")).find((row) => row.id === id)?.status).toBe("pending");
  });

  test("replaces an earlier progress line that used its retries", async () => {
    const db = await mergeQueueItem();
    const progress = await enqueueOutbox(db, {
      target: "linear",
      op: "activity",
      orderingKey: "ses-a",
      delivery: "progress",
      idempotencyKey: "progress:1",
      payload: { itemId: "item-a", kind: "action", body: "Merging", ephemeral: true },
      now: 2_000,
    });
    await seed(db, (q) =>
      q.orm.update(q.t.outbox).set({ status: "dead" }).where(eq(q.t.outbox.id, progress)),
    );

    const row = await askBudgetSpent(db);

    expect(row?.status).toBe("pending");
    expect((await listOutbox(db, "ses-a")).find((r) => r.id === progress)?.status).toBe("dropped");
  });

  test("terminal output replaces the ordered question once the item stopped waiting", async () => {
    const db = await mergeQueueItem();
    const row = await askBudgetSpent(db);
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ state: "failed" }).where(eq(q.t.workItem.id, "item-a")),
    );

    await terminal(db, "closed:item-a");

    expect((await listOutbox(db, "ses-a")).find((r) => r.id === row!.id)?.status).toBe("dropped");
  });
});
