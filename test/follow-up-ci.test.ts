import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { beginImplementRun, enterMergeQueue, getWorkItem, restart } from "../src/db";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { startTestWork, testIssue } from "./start-work";

test("an automatic CI repair restart keeps adding to the same clock", async () => {
  const { db, close } = await tempStore();
  try {
    const { id } = await startTestWork(db, testIssue("PAS-1"));
    await beginImplementRun(db, id, Date.now());
    await enterMergeQueue(db, id, {
      phase: "merge_queue",
      baseSha: "f".repeat(40),
      wipCommit: "a".repeat(40),
    });
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ awakeMs: q.t.workItem.maxAwakeMs, agentMs: 90 * 60000, closeoutMs: 90 * 60000 })
        .where(eq(q.t.workItem.id, id)),
    );
    const before = (await getWorkItem(db, id))!;
    expect(before.awakeMs).toBeGreaterThan(0);
    await restart(db, before, {
      reason: "ci",
      body: "CI failed on the pull request.",
      now: Date.now(),
    });
    const after = (await getWorkItem(db, id))!;
    expect(after.state).not.toBe("merge_queue");
    expect(after.awakeMs).toBe(before.awakeMs);
  } finally {
    await close();
  }
});
