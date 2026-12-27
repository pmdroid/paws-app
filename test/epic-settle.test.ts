import { expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { FakeClock, JOB_KIND, type WorkItemState } from "../src/core";
import { JobLoop, OutboxDispatcher, getWorkItem, listJobs, type Db } from "../src/db";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import {
  askedQuestions,
  attachTestWork,
  postedTexts,
  startTestWork,
  testIssue,
} from "./start-work";

async function harness() {
  const { db, close } = await tempStore();
  const clock = new FakeClock(1_000);
  const orchestrator = attachTestWork({
    store: db,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    clock,
    pawsRoot: tempHome(),
  });
  return {
    db,
    clock,
    orchestrator,
    close: async () => {
      await orchestrator.shutdown();
      await close();
    },
  };
}

async function workIn(db: Db, key: string, state: WorkItemState): Promise<string> {
  const { id } = await startTestWork(db, testIssue(key));
  await db.run((q) =>
    q.exec(q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, id))),
  );
  return id;
}

const states = async (db: Db, ids: readonly string[]) =>
  (
    await db.run((q) =>
      q.all(
        q.orm
          .select({ state: q.t.workItem.state })
          .from(q.t.workItem)
          .where(inArray(q.t.workItem.id, [...ids])),
      ),
    )
  ).map((row) => row.state);

test("merged and cancelled work stays as it is and posts no summary", async () => {
  const { db, orchestrator, close } = await harness();
  try {
    const merged = await workIn(db, "DONE-1", "merged");
    const cancelled = [
      await workIn(db, "GONE-1", "cancelled"),
      await workIn(db, "GONE-2", "cancelled"),
    ];
    const posted = await postedTexts(db);
    await orchestrator.reconcileExecution();
    expect(await states(db, [merged])).toEqual(["merged"]);
    expect(await states(db, cancelled)).toEqual(["cancelled", "cancelled"]);
    expect(await postedTexts(db)).toEqual(posted);
  } finally {
    await close();
  }
});

test("failed work no longer produces a stall question after ten minutes", async () => {
  const { db, clock, orchestrator, close } = await harness();
  try {
    const failed = await workIn(db, "HELD-1", "failed");
    await orchestrator.reconcileExecution();
    clock.advance(10 * 60 * 1000);
    await orchestrator.reconcileExecution();
    expect(await states(db, [failed])).toEqual(["failed"]);
    expect(await askedQuestions(db)).toEqual([]);
    expect(JSON.stringify(await postedTexts(db))).not.toContain("made no progress");
  } finally {
    await close();
  }
});

test("the orchestrator starts open work and leaves merged work alone", async () => {
  const { db, orchestrator, close } = await harness();
  try {
    const finished = await workIn(db, "DONE-1", "merged");
    const open = await startTestWork(db, testIssue("OPEN-1"));
    await orchestrator.reconcileExecution();
    expect((await getWorkItem(db, finished))?.state).toBe("merged");
    expect(
      (await listJobs(db))
        .filter((job) => job.queue === JOB_KIND.start && job.status === "pending")
        .map((job) => job.payload),
    ).toEqual([{ itemId: open.id }]);
  } finally {
    await close();
  }
});
