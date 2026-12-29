import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { setJournalSink } from "../src/core";
import { insertRun, listItemHolds, type Q } from "../src/db";
import { runRunnerSteps } from "../src/runner-placement";
import { recordPlacementRace } from "../src/scheduler";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { NOW, REPOSITORY, workspaceWithRunners } from "./runner-slot-fixture";

test("pinned items dispatch once their runner resumes and a race loop yields one pass", async () => {
  const { db, close } = await tempStore();
  try {
    const { pair, queue, pass, workspace } = await workspaceWithRunners(db);
    const runnerId = await pair("goldbox", 3, [REPOSITORY]);
    const items = ["a", "b", "c"];
    for (const itemId of items) {
      await queue(itemId);
      const { id: runId } = await insertRun(db, { itemId, status: "active", now: NOW });
      await seed(
        db,
        (q) =>
          q.orm
            .update(q.t.workItem)
            .set({ currentRunId: runId })
            .where(eq(q.t.workItem.id, itemId)),
        (q) =>
          q.orm.insert(q.t.runnerWork).values({
            runId,
            runnerId,
            workspaceId: workspace.id,
            generation: 1,
            runnerFence: 0,
            commandId: `old-${itemId}`,
            leaseUntil: NOW,
            endedAt: NOW,
            teardownConfirmedAt: NOW,
          }),
      );
      expect(
        await db.run((q) => runRunnerSteps(q, { itemId, runId, continuesSession: true })),
      ).toEqual({ previousRunnerId: runnerId });
    }
    const status = (value: string) => (q: Q) =>
      q.orm.update(q.t.runner).set({ status: value }).where(eq(q.t.runner.id, runnerId));
    await seed(db, status("paused"));
    expect(await pass()).toEqual([]);
    expect((await listItemHolds(db)).map((row) => row.blockers[0])).toEqual(
      items.map(() => expect.stringContaining("goldbox: paused")),
    );
    await seed(db, status("active"));
    recordPlacementRace(db, "a", "different-runner", "policy");
    for (let i = 0; i < 2; i++) recordPlacementRace(db, "a", runnerId, "scope");
    const lines: string[] = [];
    const restore = setJournalSink((line) => lines.push(line));
    try {
      recordPlacementRace(db, "a", runnerId, "scope");
      expect(lines).toEqual([`item a placement race loop on runner ${runnerId}: scope`]);
      expect((await pass()).sort()).toEqual(["b", "c"]);
      expect(await pass()).toEqual(["a"]);
    } finally {
      restore();
    }
  } finally {
    await close();
  }
});
