import { eq } from "drizzle-orm";
import { seed } from "../pglite-fixtures";
import { insertRun, listItemHolds, runnerSlotMoveSteps, schedulerRunnerSlots } from "../../src/db";
import { itemRunnerVerdictsSteps } from "../../src/runner-placement";
import { dispatch } from "../../src/scheduler";
import { workspaceAdmission } from "../fake-workspace";
import { workspaceWithRunners, REPOSITORY, NOW } from "../runner-slot-fixture";
import type { Proof } from "./harness";

const MINUTE = 60_000;

export default {
  covers: [
    "src/scheduler/scheduler.ts",
    "src/runner-placement/fit.ts",
    "src/runner-placement/session.ts",
    "src/db/runner-session-moves.ts",
  ],
  summary:
    "An item pinned to a full runner waits there for 29 minutes, then after 30 minutes moves to the free runner, once.",
  agent: () => [],
  async run(proof) {
    const db = proof.store;
    const { pair, queue, workspace } = await workspaceWithRunners(db);
    const full = await pair("hetzner-01", 1, [REPOSITORY]);
    const free = await pair("hetzner-02", 1, [REPOSITORY]);
    const work = (runId: string, ended: boolean) =>
      seed(db, (q) =>
        q.orm.insert(q.t.runnerWork).values({
          runId,
          runnerId: full,
          workspaceId: workspace.id,
          commandId: runId,
          generation: 1,
          runnerFence: 0,
          leaseUntil: ended ? NOW - 1 : NOW + 24 * 60 * MINUTE,
          ...(ended ? { endedAt: NOW - 1, teardownConfirmedAt: NOW - 1 } : {}),
        }),
      );
    for (const id of ["busy", "pinned"]) await queue(id);
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ state: "running" }).where(eq(q.t.workItem.id, "busy")),
    );
    await work((await insertRun(db, { itemId: "busy", now: NOW, status: "active" })).id, false);
    const run = await insertRun(db, { itemId: "pinned", now: NOW, status: "ended" });
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ currentRunId: run.id }).where(eq(q.t.workItem.id, "pinned")),
    );
    await work(run.id, true);
    const pass = async (now: number) => {
      await seed(db, (q) => q.orm.update(q.t.runner).set({ lastSeenAt: now }));
      return dispatch(db, {
        now,
        admission: workspaceAdmission(db),
        itemRunners: (q, itemId) =>
          itemRunnerVerdictsSteps(q, db, { itemId, agent: "claude", now }),
      });
    };
    await pass(NOW);
    const waited = await pass(NOW + 29 * MINUTE);
    const hold = (await listItemHolds(db)).find((h) => h.itemId === "pinned")?.blockers[0];
    proof.expect(
      "at 29 minutes the item still waits for its pinned runner",
      waited.length === 0 &&
        hold === "waiting for a free slot on hetzner-01, where its session runs (1 of 1 busy)",
      hold,
    );
    const admitted = await pass(NOW + 31 * MINUTE);
    proof.expect(
      "at 31 minutes it is admitted on the free runner",
      admitted.includes("pinned") &&
        (await schedulerRunnerSlots(db, NOW + 31 * MINUTE)).find((r) => r.itemId === "pinned")
          ?.runnerId === free,
      admitted,
    );
    const move = await db.run((q) => runnerSlotMoveSteps(q, "pinned"));
    proof.expect(
      "the move records the runner it left, for the next turn and the hourly limit",
      move?.fromRunnerId === full && move.runId === run.id,
      move,
    );
  },
} satisfies Proof;
