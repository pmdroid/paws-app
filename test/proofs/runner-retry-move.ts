import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  OUT_OF_MEMORY_MOVE_BODY,
  OUT_OF_MEMORY_REASON,
  OUT_OF_MEMORY_RETRY,
  RUNNER_MOVE,
} from "../../src/core";
import {
  insertRun,
  listItemHolds,
  recordRunnerHostStatus,
  schedulerRunnerSlots,
  setCurrentRunSteps,
} from "../../src/db";
import { itemRunnerVerdictsSteps } from "../../src/runner-placement";
import { MINIMUM_RUNNER_VERSION } from "../../src/runner-protocol";
import { seed } from "../pglite-fixtures";
import { seedCommand, seedResult, seedSlotOccupant, seedWork } from "../runner-rows";
import { workspaceWithRunners, REPOSITORY, NOW } from "../runner-slot-fixture";
import type { Proof } from "./harness";

export default {
  covers: [
    "src/scheduler/scheduler.ts",
    "src/runner-placement/{fit,session}.ts",
    "src/runner-backend/index.ts",
  ],
  summary:
    "A retry leaves the runner named by the answered move, or by the automatic move after a first out-of-memory stop, and prefers the new runner.",
  agent: () => [],
  async run(proof) {
    const db = proof.store;
    const { pair, queue, pass, workspace } = await workspaceWithRunners(db);
    const a = await pair("A", 1, [REPOSITORY]);
    const b = await pair("B", 1, [REPOSITORY]);
    const memory = (runnerId: string, gib: number) =>
      recordRunnerHostStatus(
        db,
        runnerId,
        { memoryTotalBytes: gib * 1024 ** 3, runnerVersion: MINIMUM_RUNNER_VERSION.join(".") },
        NOW,
      );
    await memory(a, 16);
    await memory(b, 16);
    async function endedOnA(itemId: string, oom = false) {
      const now = NOW - 3;
      const run = await insertRun(db, { itemId, now, status: "ended" });
      const payload = Buffer.from(
        JSON.stringify({ runnerId: a, runId: run.id, profile: { agent: "claude" }, issuedAt: now }),
      ).toString("base64url");
      await db.run((q) => setCurrentRunSteps(q, itemId, run.id));
      await seedWork(db, run.id, a, {
        workspaceId: workspace.id,
        commandId: run.id,
        endedAt: now,
        leaseUntil: now,
      });
      await seedCommand(db, run.id, {
        runnerId: a,
        runId: run.id,
        kind: "run",
        envelope: { payload },
      });
      await seedResult(db, run.id, run.id, {
        stopReason: "end_turn",
        sessionId: run.id,
        ...(oom ? { failureReason: OUT_OF_MEMORY_REASON } : {}),
      });
      return run.id;
    }
    await seedSlotOccupant(db, a, workspace.id, NOW);
    await queue("oom");
    const oomRun = await endedOnA("oom", true);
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
    const holds = async (itemId = "oom") =>
      (await listItemHolds(db)).find((hold) => hold.itemId === itemId)?.blockers;
    const admittedTo = async (itemId: string, runnerId: string) =>
      (await schedulerRunnerSlots(db, NOW)).some(
        (row) => row.itemId === itemId && row.runnerId === runnerId,
      );
    await answer("oom", oomRun, OUT_OF_MEMORY_RETRY, OUT_OF_MEMORY_REASON);
    await pass();
    const waiting = "Waiting for a free runner";
    proof.expect("retry here waits for A", (await holds())?.[0] === waiting, await holds());
    await seed(db, (q) =>
      q.orm.update(q.t.question).set({ answer: RUNNER_MOVE }).where(eq(q.t.question.id, "oom")),
    );
    await pass();
    const moreMemory = "waiting for a runner with more memory than A";
    proof.expect("equal memory holds the move", (await holds())?.[0] === moreMemory, await holds());

    await queue("auto");
    await endedOnA("auto", true);
    await seed(db, (q) =>
      q.orm.insert(q.t.workItemEvent).values({
        itemId: "auto",
        version: 100,
        at: NOW - 1,
        fromState: "running",
        toState: "queued",
        event: "restart",
        kind: "restart",
        reason: "follow_up",
        payloadDigest: createHash("sha256").update(OUT_OF_MEMORY_MOVE_BODY).digest("hex"),
      }),
    );
    await pass();
    proof.expect(
      "the automatic out-of-memory move holds for more memory without a question",
      (await holds("auto"))?.[0] === moreMemory,
      await holds("auto"),
    );
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ state: "cancelled" }).where(eq(q.t.workItem.id, "auto")),
    );

    await queue("quieter");
    const quieterRun = await endedOnA("quieter");
    await answer("quieter", quieterRun, "quieter-runner");
    await pass();
    proof.expect("quieter-runner places on B at equal memory", await admittedTo("quieter", b));

    const c = await pair("C", 1, [REPOSITORY]);
    await memory(c, 32);
    await pass();
    proof.expect(
      "OOM retry places on C, which has more memory, and clears the hold",
      (await admittedTo("oom", c)) && !(await holds()),
    );
    const payload = Buffer.from(JSON.stringify({ issuedAt: NOW })).toString("base64url");
    await seedCommand(db, "retried", {
      runnerId: b,
      runId: quieterRun,
      generation: 2,
      kind: "run",
      envelope: { payload },
    });
    await seedResult(db, quieterRun, "retried", { stopReason: "end_turn" }, 2);
    await seed(db, (q) =>
      q.orm
        .update(q.t.runnerWork)
        .set({ runnerId: b, commandId: "retried" })
        .where(eq(q.t.runnerWork.runId, quieterRun)),
    );
    const verdicts = await db.run((q) =>
      itemRunnerVerdictsSteps(q, db, { itemId: "quieter", agent: "claude", now: NOW }),
    );
    proof.expect(
      "a restart prefers B after the retry",
      verdicts?.runners.find((r) => r.rejection === null)?.id === b,
      verdicts,
    );
  },
} satisfies Proof;
