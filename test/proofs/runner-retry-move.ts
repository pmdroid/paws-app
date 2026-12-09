import { eq } from "drizzle-orm";
import { OUT_OF_MEMORY_REASON, OUT_OF_MEMORY_RETRY, RUNNER_MOVE } from "../../src/core";
import {
  applyWorkItemEvent,
  insertRun,
  listItemHolds,
  recordRunnerHostStatus,
  schedulerRunnerSlots,
} from "../../src/db";
import { itemRunnerVerdictsSteps } from "../../src/runner-placement";
import { MINIMUM_RUNNER_VERSION } from "../../src/runner-protocol";
import { seed } from "../pglite-fixtures";
import { seedCommand, seedResult, seedWork } from "../runner-rows";
import { workspaceWithRunners, REPOSITORY, NOW } from "../runner-slot-fixture";
import type { Proof } from "./harness";

export default {
  covers: [
    "src/scheduler/scheduler.ts",
    "src/runner-placement/fit.ts",
    "src/runner-placement/session.ts",
    "src/runner-backend/index.ts",
  ],
  summary: "A retry leaves the runner named by the answered move and pins to the new runner.",
  agent: () => [],
  async run(proof) {
    const db = proof.store;
    const { pair, queue, pass, workspace } = await workspaceWithRunners(db);
    const a = await pair("A", 1, [REPOSITORY]);
    const b = await pair("B", 2, [REPOSITORY]);
    const memory = (runnerId: string, gib: number) =>
      recordRunnerHostStatus(
        db,
        runnerId,
        { memoryTotalBytes: gib * 1024 ** 3, runnerVersion: MINIMUM_RUNNER_VERSION.join(".") },
        NOW,
      );
    await memory(a, 16);
    await memory(b, 16);
    async function placed(itemId: string, runnerId: string, ended = false, oom = false) {
      const now = ended ? NOW - 2 : NOW;
      const run = await insertRun(db, { itemId, now, status: ended ? "ended" : "active" });
      const payload = Buffer.from(
        JSON.stringify({ runnerId, runId: run.id, profile: { agent: "claude" } }),
      ).toString("base64url");
      await seed(db, (q) =>
        q.orm.update(q.t.workItem).set({ currentRunId: run.id }).where(eq(q.t.workItem.id, itemId)),
      );
      await seedWork(db, run.id, runnerId, {
        workspaceId: workspace.id,
        commandId: run.id,
        ...(ended ? { endedAt: now, leaseUntil: now } : {}),
      });
      await seedCommand(db, run.id, {
        runnerId,
        runId: run.id,
        kind: "run",
        envelope: { payload },
      });
      if (ended)
        await seedResult(db, run.id, run.id, {
          stopReason: "end_turn",
          sessionId: run.id,
          ...(oom ? { failureReason: OUT_OF_MEMORY_REASON } : {}),
        });
      return run.id;
    }
    await queue("busy");
    await applyWorkItemEvent(db, "busy", "dispatched");
    await placed("busy", a);
    await queue("oom");
    const oomRun = await placed("oom", a, true, true);
    const answer = (itemId: string, runId: string, value: string, reason?: string) =>
      seed(db, (q) =>
        q.orm.insert(q.t.question).values({
          id: itemId,
          itemId,
          runId,
          sessionId: `session-${itemId}`,
          kind: reason ? "runner-wait" : "agent",
          ...(reason ? { reason } : {}),
          body: "How should this work continue?",
          status: "answered",
          answer: value,
          createdAt: NOW - 2,
          answeredAt: NOW - 1,
        }),
      );
    const holds = async () =>
      (await listItemHolds(db)).find((hold) => hold.itemId === "oom")?.blockers;
    const admittedToB = async (itemId: string) =>
      (await schedulerRunnerSlots(db, NOW)).some(
        (row) => row.itemId === itemId && row.runnerId === b,
      );
    await answer("oom", oomRun, OUT_OF_MEMORY_RETRY, OUT_OF_MEMORY_REASON);
    await pass();
    proof.expect(
      "retry here waits for A",
      (await holds())?.[0] === "waiting for a free slot on A, where its session runs (1 of 1 busy)",
      await holds(),
    );
    await seed(db, (q) =>
      q.orm.update(q.t.question).set({ answer: RUNNER_MOVE }).where(eq(q.t.question.id, "oom")),
    );
    await pass();
    proof.expect(
      "an equal-memory runner leaves the item waiting for more memory",
      (await holds())?.[0] === "waiting for a runner with more memory than A",
      await holds(),
    );

    await queue("quieter");
    await answer("quieter", await placed("quieter", a, true), "quieter-runner");
    await pass();
    proof.expect(
      "the quieter-runner answer places the item on B at equal memory",
      await admittedToB("quieter"),
    );

    await memory(b, 32);
    await pass();
    proof.expect(
      "the OOM retry takes the larger runner with no remaining hold",
      (await admittedToB("oom")) && !(await holds()),
      await holds(),
    );
    await placed("oom", b);
    const verdicts = await db.run((q) =>
      itemRunnerVerdictsSteps(q, db, { itemId: "oom", agent: "claude", now: NOW }),
    );
    proof.expect(
      "a restart pins to B once the retry starts there",
      verdicts?.pinnedRunnerId === b,
      verdicts,
    );
  },
} satisfies Proof;
