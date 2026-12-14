import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { JOB_KIND } from "../src/core";
import {
  enqueueJob,
  JobLoop,
  leasedRunnerWorkCommandSteps,
  listJobs,
  loseActiveItemRunsSteps,
  markRunSteps,
  closeRunnerTurnWaitSteps,
  parkRunnerTurnWaitSteps,
  releaseRunCapacitySteps,
  runnerTurnWaitKey,
  runnerTurnWaitSteps,
  runnerWorkAssignmentSteps,
  setRunnerWorkConsumedSequenceSteps,
  setRunnerWorkCursorSteps,
  type Db,
} from "../src/db";
import { RUNNER_LEASE_GRACE_MS } from "../src/runner-protocol";
import {
  RUNNER_TURN_WAIT_RECHECK_MS,
  runnerTurnWaitHandler,
  STOP_CHECKPOINT_WINDOW_MS,
} from "../src/runner-work";
import { runnerWorkFixture } from "./runner-work-fixture";

const waits = async (db: Db) =>
  (await listJobs(db))
    .filter((job) => job.queue === JOB_KIND.runnerTurn)
    .map((job) => ({ key: job.jobKey, status: job.status, payload: job.payload }));

const commands = (db: Db) =>
  db.run((q) => q.all(q.orm.select({ id: q.t.runnerCommand.id }).from(q.t.runnerCommand)));

test("a rollback at dispatch keeps neither the command nor its wait", async () => {
  const f = await runnerWorkFixture();
  try {
    const command = f.runCommand(1);
    await expect(
      f.db.transaction((q) =>
        f.work.assignSteps(q, command, false, function* (tx) {
          expect(yield* runnerTurnWaitSteps(tx, f.run.id)).toMatchObject({
            commandId: command.id,
          });
          throw new Error("dispatch failed");
        }),
      ),
    ).rejects.toThrow("dispatch failed");
    expect(await commands(f.db)).toEqual([]);
    expect(await f.db.run((q) => runnerWorkAssignmentSteps(q, f.run.id))).toBeNull();
    expect(await waits(f.db)).toEqual([]);

    await enqueueJob(f.db, { queue: "fixture.block", jobKey: runnerTurnWaitKey(f.run.id, 1) });
    await expect(f.work.assign(command)).rejects.toThrow();
    expect(await commands(f.db)).toEqual([]);
    expect(await f.db.run((q) => runnerWorkAssignmentSteps(q, f.run.id))).toBeNull();
    expect(await waits(f.db)).toEqual([]);
  } finally {
    await f.close();
  }
}, 30_000);

test("another worker reloads the same command, deadline and consumed sequence after a crash", async () => {
  const f = await runnerWorkFixture();
  try {
    const command = f.runCommand(1);
    const deadline = command.expiresAt - 90_000;
    await f.db.transaction((q) => f.work.assignSteps(q, command, false, undefined, deadline));
    await f.db.run((q) => setRunnerWorkConsumedSequenceSteps(q, f.run.id, 1, 4));
    const before = await f.db.run((q) => runnerTurnWaitSteps(q, f.run.id));

    await f.reopen();
    const after = await f.db.run((q) => runnerTurnWaitSteps(q, f.run.id));
    expect(after).toEqual(before);
    expect(after).toMatchObject({
      runId: f.run.id,
      commandId: command.id,
      generation: 1,
      deadline,
      wakeAt: command.expiresAt,
      consumedSequence: 4,
      resultReady: false,
    });
    const attached = await f.db.run((q) =>
      leasedRunnerWorkCommandSteps(q, f.run.id, f.clock.at - RUNNER_LEASE_GRACE_MS),
    );
    expect(attached).toMatchObject({ generation: 1, cursor: 4 });

    await expect(f.work.assign(command)).rejects.toThrow("Run assignment generation conflicts.");
    await expect(f.work.assign(f.runCommand(2))).rejects.toThrow(
      "Run assignment generation conflicts.",
    );
    expect(await commands(f.db)).toEqual([{ id: command.id }]);
    expect(await waits(f.db)).toEqual([
      {
        key: runnerTurnWaitKey(f.run.id, 1),
        status: "pending",
        payload: { runId: f.run.id, commandId: command.id, generation: 1, deadline },
      },
    ]);
  } finally {
    await f.close();
  }
}, 30_000);

test("a result right after dispatch is visible to the wait, which ends when the turn finishes", async () => {
  const f = await runnerWorkFixture();
  try {
    const { command, submit } = await f.admit(1);
    await submit();
    expect(await f.db.run((q) => runnerTurnWaitSteps(q, f.run.id))).toMatchObject({
      commandId: command.id,
      generation: 1,
      consumedSequence: 0,
      resultReady: true,
    });
    await f.work.finish(f.run.id, 1);
    expect(await f.db.run((q) => runnerTurnWaitSteps(q, f.run.id))).toBeNull();
    expect((await waits(f.db)).map((wait) => wait.status)).toEqual(["done"]);
  } finally {
    await f.close();
  }
}, 30_000);

test("a cancel ends the generation's wait", async () => {
  const f = await runnerWorkFixture();
  try {
    await f.admit(1);
    await f.work.enqueue({
      id: randomUUID(),
      runnerId: f.runnerId,
      workspaceId: f.workspaceId,
      issuedAt: f.clock.at,
      expiresAt: f.clock.at + 60_000,
      type: "cancel",
      runId: f.run.id,
      generation: 1,
    });
    expect(await f.db.run((q) => runnerTurnWaitSteps(q, f.run.id))).toBeNull();
    expect((await waits(f.db)).map((wait) => wait.status)).toEqual(["cancelled"]);
  } finally {
    await f.close();
  }
}, 30_000);

test("a run that is lost or ends closes its wait", async () => {
  for (const end of ["lost", "ended", "item", "release"] as const) {
    const f = await runnerWorkFixture();
    try {
      await f.admit(1);
      await f.db.run((q) =>
        end === "item"
          ? loseActiveItemRunsSteps(q, f.run.itemId, f.clock.at)
          : end === "release"
            ? releaseRunCapacitySteps(q, f.run.id, f.clock.at)
            : markRunSteps(q, f.run.id, end, f.clock.at),
      );
      expect((await waits(f.db)).map((wait) => wait.status)).toEqual(["cancelled"]);
    } finally {
      await f.close();
    }
  }
}, 60_000);

test("parking again at the same run and generation reopens the one wait for the new command", async () => {
  const f = await runnerWorkFixture();
  try {
    const first = await f.admit(1);
    await f.db.run((q) => closeRunnerTurnWaitSteps(q, f.run.id, 1, "done", null, f.clock.at));
    const commandId = randomUUID();
    await f.db.run((q) =>
      parkRunnerTurnWaitSteps(q, {
        runId: f.run.id,
        commandId,
        generation: 1,
        deadline: f.clock.at + 30_000,
        wakeAt: f.clock.at + 60_000,
        now: f.clock.at,
      }),
    );
    expect(await waits(f.db)).toEqual([
      {
        key: runnerTurnWaitKey(f.run.id, 1),
        status: "pending",
        payload: expect.objectContaining({ commandId, generation: 1 }),
      },
    ]);
    expect(commandId).not.toBe(first.command.id);
  } finally {
    await f.close();
  }
}, 30_000);

test("a replacement generation supersedes the stale wait and retries never lower the sequence", async () => {
  const f = await runnerWorkFixture();
  try {
    const first = await f.admit(1);
    await f.db.run((q) => setRunnerWorkConsumedSequenceSteps(q, f.run.id, 1, 3));
    f.clock.at += 60_001 + RUNNER_LEASE_GRACE_MS;
    const second = await f.admit(2);
    expect(await waits(f.db)).toEqual([
      expect.objectContaining({ key: runnerTurnWaitKey(f.run.id, 1), status: "cancelled" }),
      expect.objectContaining({ key: runnerTurnWaitKey(f.run.id, 2), status: "pending" }),
    ]);
    await expect(first.submit()).rejects.toThrow();
    expect(await f.db.run((q) => runnerTurnWaitSteps(q, f.run.id))).toMatchObject({
      commandId: second.command.id,
      generation: 2,
      consumedSequence: 0,
      resultReady: false,
    });

    await f.db.run((q) => setRunnerWorkConsumedSequenceSteps(q, f.run.id, 2, 7));
    await f.db.run((q) => setRunnerWorkConsumedSequenceSteps(q, f.run.id, 2, 5));
    await f.db.run((q) => setRunnerWorkCursorSteps(q, f.run.id, 2, 2));
    await f.db.run((q) => setRunnerWorkConsumedSequenceSteps(q, f.run.id, 1, 9));
    expect(await f.db.run((q) => runnerTurnWaitSteps(q, f.run.id))).toMatchObject({
      generation: 2,
      consumedSequence: 7,
    });
  } finally {
    await f.close();
  }
}, 30_000);

test("a dispatch without a deadline keeps the stop checkpoint window before expiry", async () => {
  const f = await runnerWorkFixture();
  try {
    const { command } = await f.admit(1);
    expect(await f.db.run((q) => runnerTurnWaitSteps(q, f.run.id))).toMatchObject({
      commandId: command.id,
      deadline: command.expiresAt - STOP_CHECKPOINT_WINDOW_MS,
      wakeAt: command.expiresAt,
    });
  } finally {
    await f.close();
  }
}, 30_000);

test("the consumed cursor never moves backwards and still moves forwards", async () => {
  const f = await runnerWorkFixture();
  try {
    await f.admit(1);
    const consumed = async () =>
      (await f.db.run((q) => runnerTurnWaitSteps(q, f.run.id)))?.consumedSequence;
    await f.db.run((q) => setRunnerWorkCursorSteps(q, f.run.id, 1, 6));
    expect(await consumed()).toBe(6);
    await f.db.run((q) => setRunnerWorkCursorSteps(q, f.run.id, 1, 2));
    await f.db.run((q) => setRunnerWorkConsumedSequenceSteps(q, f.run.id, 1, 4));
    expect(await consumed()).toBe(6);
    await f.db.run((q) => setRunnerWorkCursorSteps(q, f.run.id, 1, 9));
    expect(await consumed()).toBe(9);
  } finally {
    await f.close();
  }
}, 30_000);

test("a due wait parks again while its command is outstanding and completes once it is not", async () => {
  const f = await runnerWorkFixture();
  try {
    const { command } = await f.admit(1);
    const clock = { now: () => f.clock.at, mono: () => f.clock.at };
    const jobs = new JobLoop(f.db, clock);
    jobs.register(JOB_KIND.runnerTurn, runnerTurnWaitHandler(f.db, { now: clock.now }));
    const wait = async () => (await listJobs(f.db)).filter((j) => j.queue === JOB_KIND.runnerTurn);

    f.clock.at = command.expiresAt + 1;
    expect((await jobs.tick())?.queue).toBe(JOB_KIND.runnerTurn);
    expect(await wait()).toEqual([
      expect.objectContaining({
        status: "pending",
        runAt: f.clock.at + RUNNER_TURN_WAIT_RECHECK_MS,
      }),
    ]);
    expect(await f.db.run((q) => runnerTurnWaitSteps(q, f.run.id))).toMatchObject({
      commandId: command.id,
    });

    await f.db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.runnerWork)
          .set({ endedAt: f.clock.at })
          .where(eq(q.t.runnerWork.runId, f.run.id)),
      ),
    );
    f.clock.at += RUNNER_TURN_WAIT_RECHECK_MS;
    expect((await jobs.tick())?.queue).toBe(JOB_KIND.runnerTurn);
    expect((await wait()).map((j) => j.status)).toEqual(["done"]);
  } finally {
    await f.close();
  }
}, 30_000);
