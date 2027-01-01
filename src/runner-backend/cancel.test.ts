import { afterEach, expect, test } from "bun:test";
import { and, eq, ne } from "drizzle-orm";
import { confirmRunnerWorkSteps, sendExecutionSteps } from "../db";
import { RunnerCapacityWait } from "../core";
import type { RunnerWork } from "../runner-work";
import { createRemoteCancellation } from "./cancel";
import { createTurnStop } from "./stop";
import { describePglite, withoutForeignKeys, type PgliteTestDb } from "../../test/pglite-fixtures";
import { seedCommand, seedRun, seedRunner, seedWork } from "../../test/runner-rows";

const open: PgliteTestDb[] = [];
afterEach(async () => {
  for (const handle of open.splice(0)) await handle.close();
});

function recordingWork() {
  const enqueued: unknown[] = [];
  const work = {
    enqueueSteps(_q: unknown, command: unknown) {
      enqueued.push(command);
      return [][Symbol.iterator]();
    },
  } as unknown as RunnerWork;
  return { work, enqueued };
}

describePglite((connect) => {
  async function fixture(runner: Parameters<typeof seedRunner>[2]) {
    const handle = await connect();
    open.push(handle);
    const db = handle.db;
    await withoutForeignKeys(db);
    await seedRunner(db, "box", runner);
    await seedRun(db, "ended", "item");
    await seedWork(db, "ended", "box", { endedAt: 1 });
    await seedRun(db, "open", "item");
    await seedWork(db, "open", "box", { generation: 1, leaseUntil: 500_000 });
    return db;
  }

  test("Stop only requests a checkpoint once the runner has acknowledged or reported the turn", async () => {
    const db = await fixture({ lastSeenAt: 1 });
    const expiresAt = 1_000_000;
    async function turn(runId: string, more: { acknowledgedAt?: number } = {}) {
      const id = `command-${runId}`;
      const command = { type: "run", itemId: runId, runId, generation: 1, id };
      await seedCommand(db, id, {
        ...{ runnerId: "box", kind: "run", runId, expiresAt, ...more },
        envelope: { payload: command },
      });
      await db.run(function* (q) {
        yield* q.exec(
          q.orm.insert(q.t.workItem).values({
            ...{
              id: runId,
              delegationId: runId,
              sessionId: runId,
              branchName: runId,
              title: runId,
            },
            ...{ currentRunId: runId, position: 1 },
            ...{ state: "running" as const, createdAt: 1, updatedAt: 1 },
          }),
        );
        const sent = { dispatchId: id, until: 900_000 };
        const executionId = yield* sendExecutionSteps(
          q,
          {
            ...{ workspaceId: "w", team: null, kind: "runner", key: runId, changes: false },
            ...{ input: { runId }, allowedBy: null, limitMs: 900_000 },
          },
          sent,
          1,
        );
        yield* q.exec(
          q.orm
            .insert(q.t.workExecution)
            .values({ executionId, itemId: runId, purpose: "implement", base: "a" }),
        );
        yield* q.exec(
          q.orm
            .update(q.t.runnerWork)
            .set({ executionId, commandId: id })
            .where(eq(q.t.runnerWork.runId, runId)),
        );
      });
    }
    const asked = (runId: string) =>
      db.run((q) =>
        q.all(
          q.orm
            .select({ kind: q.t.runnerCommand.kind })
            .from(q.t.runnerCommand)
            .where(and(eq(q.t.runnerCommand.runId, runId), ne(q.t.runnerCommand.kind, "run"))),
        ),
      );
    let clock = 0;
    const stop = createTurnStop({ store: db, now: () => (clock += 200_000), pollIntervalMs: 1 });
    await turn("open");
    await stop("open", "stopped");
    expect(await asked("open")).toEqual([{ kind: "cancel" }]);
    for (const [runId, more] of [["reported"], ["admitted", { acknowledgedAt: 1 }]] as const) {
      clock = -199_000;
      await seedRun(db, runId, "item");
      await seedWork(db, runId, "box", { generation: 1, leaseUntil: 500_000 });
      await turn(runId, more);
      if (runId === "reported")
        await db.run((q) => confirmRunnerWorkSteps(q, { runId, generation: 1, at: 3 }));
      await stop(runId, "stopped");
      expect((await asked(runId)).map(({ kind }) => kind)).toEqual(["checkpoint", "cancel"]);
    }
  });

  test("cancelling an item on a revoked runner resolves at once without a cancel", async () => {
    const db = await fixture({ status: "revoked", revokedAt: 5 });
    const { work, enqueued } = recordingWork();
    const stopped: string[] = [];
    const cancelItem = createRemoteCancellation({
      store: db,
      work,
      stopTurn: async (runId) => {
        stopped.push(runId);
      },
    });
    await cancelItem("item");
    expect(enqueued).toEqual([]);
    expect(stopped).toEqual([]);
  });

  test("whoever closes while a turn still saves its work doesn't cancel it", async () => {
    const db = await fixture({ lastSeenAt: 1 });
    const { work, enqueued } = recordingWork();
    const closing = new AbortController();
    const cancelItem = createRemoteCancellation({
      ...{ store: db, work, pollIntervalMs: 1 },
      stopTurn: async () => closing.abort(),
    });
    await expect(cancelItem("item", closing.signal)).rejects.toThrow("aborted");
    expect(enqueued).toEqual([]);
  });

  test("cancelling an item on a paused runner still asks it and waits", async () => {
    const db = await fixture({ status: "paused" });
    const { work, enqueued } = recordingWork();
    let clock = 0;
    const cancelItem = createRemoteCancellation({
      store: db,
      work,
      now: () => (clock += 70_000),
      pollIntervalMs: 1,
    });
    await expect(cancelItem("item")).rejects.toBeInstanceOf(RunnerCapacityWait);
    expect(enqueued).toHaveLength(1);
  });
});
