import { expect, mock, test } from "bun:test";
import { FakeClock } from "../core";
import {
  applyWorkItemEvent,
  beginImplementRun,
  ensureCloseoutProgress,
  getWorkItem,
  insertQueuedItem,
  saveCheckpoint,
  startUsagePause,
  type Db,
} from "../db";
import { findOpenQuestion } from "../questions";
import { checkCloseout } from "../../test/closeout-liveness";
import { tempStore } from "../../test/pglite";
import { seed } from "../../test/pglite-fixtures";
import { workspaceWithRunners } from "../../test/runner-slot-fixture";

async function verifyingItem(id: string, db: Db, now: number) {
  await insertQueuedItem(db, { id, sessionKey: `ses-${id}`, now });
  await beginImplementRun(db, id, now);
  await applyWorkItemEvent(db, id, "turn_ended", { now });
  await saveCheckpoint(db, id, {
    phase: "verifying",
    baseSha: "base",
    wipCommit: "head",
  });
}

test("runner events and a live lease protect quiet Closeout checks", async () => {
  const { db, close } = await tempStore();
  try {
    const startedAt = Date.now() + 1_000;
    const clock = new FakeClock(startedAt);
    await verifyingItem("checks", db, clock.now());
    const runId = (await getWorkItem(db, "checks"))!.currentRunId!;
    const { workspace, pair } = await workspaceWithRunners(db);
    const runnerId = await pair("Runner", 1, null);
    await seed(db, (q) =>
      q.orm.insert(q.t.runnerWork).values({
        runId,
        runnerId,
        workspaceId: workspace.id,
        generation: 1,
        runnerFence: 0,
        commandId: "checks-command",
        leaseUntil: clock.now(),
      }),
    );
    const cancel = mock(async (_id: string) => {});
    const recover = (withChecks = true) =>
      checkCloseout(db, {
        now: clock.now(),
        checksActivity: () => (withChecks ? { since: startedAt, running: false } : undefined),
        cancel,
        journal: () => {},
      });
    for (let sequence = 1; sequence <= 4; sequence++) {
      clock.advance(4 * 60_000);
      await seed(db, (q) =>
        q.orm.insert(q.t.runnerEvent).values({
          runId,
          generation: 1,
          sequence,
          payload: {},
          receivedAt: clock.now(),
        }),
      );
    }
    clock.advance(4 * 60_000);
    await recover();
    expect(cancel).not.toHaveBeenCalled();
    await seed(db, (q) =>
      q.orm.update(q.t.runnerWork).set({
        leaseUntil: clock.now() + 60 * 60_000,
      }),
    );
    clock.advance(30 * 60_000);
    await recover();
    await recover(false);
    expect(cancel).not.toHaveBeenCalled();
    await seed(db, (q) => q.orm.update(q.t.runnerWork).set({ endedAt: clock.now() }));
    await ensureCloseoutProgress(
      db,
      "checks",
      {
        taskId: "checks",
        base: "base",
        head: "head",
        policyDigest: "policy",
        policyPath: null,
      },
      clock.now(),
      false,
    );
    clock.advance(40 * 60_000 - 1);
    await recover();
    expect(cancel).not.toHaveBeenCalled();
    clock.advance(1);
    await recover();
    expect(cancel).toHaveBeenCalledTimes(1);
  } finally {
    await close();
  }
});

test("a usage pause is not a stall, and one failed cancel leaves the other items recovered", async () => {
  const { db, close } = await tempStore();
  try {
    const clock = new FakeClock(Date.now() + 1000);
    for (const id of ["paused", "broken", "quiet"]) await verifyingItem(id, db, clock.now());
    await startUsagePause(db, {
      runId: (await getWorkItem(db, "paused"))!.currentRunId!,
      itemId: "paused",
      agent: "cursor",
      runnerId: null,
      pausedAt: clock.now(),
      resetsAt: null,
      resumeAt: clock.now() + 120 * 60_000,
    });
    clock.advance(90 * 60_000);
    const lines: string[] = [];
    await checkCloseout(db, {
      now: clock.now(),
      cancel: async (id) => {
        if (id === "broken") throw new Error("runner did not confirm");
      },
      journal: (line) => lines.push(line),
    });
    expect((await findOpenQuestion(db, "ses-quiet"))?.reason).toBe("closeout_quiet");
    expect(await findOpenQuestion(db, "ses-paused")).toBeNull();
    expect(await findOpenQuestion(db, "ses-broken")).toBeNull();
    expect(lines.join(" ")).toContain("runner did not confirm");
  } finally {
    await close();
  }
});
