import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { JOB_KIND } from "../src/core";
import {
  attachableRunnerWorkCommandSteps,
  claimNextJob,
  claimRun,
  createRunWaker,
  enqueueJob,
  getRun,
  getWorkItem,
  holdRunnerTurnWaitSteps,
  INSTANCE_DEAD_MS,
  JobLoop,
  listJobs,
  PUBLICATION_RECOVERY_JOB,
  registerInstance,
  whileJobSlotReleased,
  runOwner,
  runnerTurnWaitClaimedSteps,
  runnerTurnWaitKey,
  runnerTurnWaitSteps,
  syncSteps,
  takeOverGoneRuns,
  wakeRunnerTurnWaitSteps,
  type Db,
} from "../src/db";
import { prepareIssueVm, type IssueVmPlacementState } from "../src/loop/issue-vm-placement";
import { RUNNER_LEASE_GRACE_MS } from "../src/runner-protocol";
import { recordRunnerResultSteps } from "../src/runner-results";
import { RUNNER_TURN_WAIT_RECHECK_MS, runnerTurnWaitHandler } from "../src/runner-work";
import { runnerWorkFixture } from "./runner-work-fixture";
import { waitFor } from "./wait-for";

const turnWait = async (db: Db, runId: string, generation = 1) =>
  (await listJobs(db)).find((job) => job.jobKey === runnerTurnWaitKey(runId, generation));

const resumes = async (db: Db) =>
  (await listJobs(db)).filter((job) => job.queue === JOB_KIND.resume);

test("with one worker slot a second job runs while the first waits, and the first resumes after", async () => {
  const f = await runnerWorkFixture();
  const controller = new AbortController();
  try {
    const clock = { now: () => Date.now(), mono: () => performance.now() };
    const jobs = new JobLoop(f.db, clock, { concurrency: 1, pollMs: 10 });
    const order: string[] = [];
    let respond!: () => void;
    const responded = new Promise<void>((resolve) => (respond = resolve));
    let waiting!: () => void;
    const waits = new Promise<void>((resolve) => (waiting = resolve));
    jobs.register("fixture.turn", async () => {
      order.push("turn dispatched");
      await whileJobSlotReleased(async () => {
        waiting();
        await responded;
      });
      order.push(`turn resumed with ${jobs.liveness().inFlight} slot`);
    });
    jobs.register("fixture.other", () => {
      order.push(`other ran with ${jobs.liveness().inFlight} slot`);
    });
    await enqueueJob(f.db, { queue: "fixture.turn", jobKey: "turn" });
    const running = jobs.run(controller.signal);
    await waits;
    await enqueueJob(f.db, { queue: "fixture.other", jobKey: "other" });
    await waitFor(
      async () => (await listJobs(f.db)).find((j) => j.jobKey === "other")?.status === "done",
    );
    respond();
    await waitFor(
      async () => (await listJobs(f.db)).find((j) => j.jobKey === "turn")?.status === "done",
    );
    expect(order).toEqual(["turn dispatched", "other ran with 1 slot", "turn resumed with 1 slot"]);
    await waitFor(() => jobs.liveness().inFlight === 0);
    controller.abort();
    await running;
  } finally {
    controller.abort();
    await f.close();
  }
}, 30_000);

test("a woken turn waits for a free slot instead of running past the limit", async () => {
  const f = await runnerWorkFixture();
  const controller = new AbortController();
  try {
    const clock = { now: () => Date.now(), mono: () => performance.now() };
    const jobs = new JobLoop(f.db, clock, { concurrency: 1, pollMs: 10 });
    const order: string[] = [];
    let respond!: () => void;
    const responded = new Promise<void>((resolve) => (respond = resolve));
    let waiting!: () => void;
    const waits = new Promise<void>((resolve) => (waiting = resolve));
    let finishOther!: () => void;
    const otherDone = new Promise<void>((resolve) => (finishOther = resolve));
    jobs.register("fixture.turn", async () => {
      await whileJobSlotReleased(async () => {
        waiting();
        await responded;
        order.push("turn woke");
      });
      order.push(`turn resumed with ${jobs.liveness().inFlight} slot`);
    });
    jobs.register("fixture.other", async () => {
      order.push("other started");
      await otherDone;
      order.push("other finished");
    });
    await enqueueJob(f.db, { queue: "fixture.turn", jobKey: "turn" });
    const running = jobs.run(controller.signal);
    await waits;
    await enqueueJob(f.db, { queue: "fixture.other", jobKey: "other" });
    await waitFor(() => order.includes("other started"));
    respond();
    await waitFor(() => order.includes("turn woke"));
    expect(order).toEqual(["other started", "turn woke"]);
    expect(jobs.liveness().inFlight).toBe(1);
    finishOther();
    await waitFor(
      async () => (await listJobs(f.db)).find((j) => j.jobKey === "turn")?.status === "done",
    );
    expect(order).toEqual([
      "other started",
      "turn woke",
      "other finished",
      "turn resumed with 1 slot",
    ]);
    await waitFor(() => jobs.liveness().inFlight === 0);
    controller.abort();
    await running;
  } finally {
    controller.abort();
    await f.close();
  }
}, 30_000);

test("without a released slot the second job waits for the first", async () => {
  const f = await runnerWorkFixture();
  const controller = new AbortController();
  try {
    const clock = { now: () => Date.now(), mono: () => performance.now() };
    const jobs = new JobLoop(f.db, clock, { concurrency: 1, pollMs: 10 });
    const order: string[] = [];
    let respond!: () => void;
    const responded = new Promise<void>((resolve) => (respond = resolve));
    let waiting!: () => void;
    const waits = new Promise<void>((resolve) => (waiting = resolve));
    jobs.register("fixture.turn", async () => {
      waiting();
      await responded;
      order.push("turn");
    });
    jobs.register("fixture.other", () => {
      order.push("other");
    });
    await enqueueJob(f.db, { queue: "fixture.turn", jobKey: "turn" });
    const running = jobs.run(controller.signal);
    await waits;
    await enqueueJob(f.db, { queue: "fixture.other", jobKey: "other" });
    respond();
    await waitFor(
      async () => (await listJobs(f.db)).find((j) => j.jobKey === "other")?.status === "done",
    );
    expect(order).toEqual(["turn", "other"]);
    controller.abort();
    await running;
  } finally {
    controller.abort();
    await f.close();
  }
}, 30_000);

test("an accepted result makes the wait due in its transaction and a duplicate does not wake it again", async () => {
  const f = await runnerWorkFixture();
  try {
    const { command, submit } = await f.admit(1);
    expect((await turnWait(f.db, f.run.id))?.runAt).toBe(command.expiresAt);
    f.clock.at += 1_000;
    const resultAt = f.clock.at;
    expect(await submit()).toEqual({ duplicate: false });
    expect(await turnWait(f.db, f.run.id)).toMatchObject({ status: "pending", runAt: resultAt });
    expect(await f.db.run((q) => runnerTurnWaitSteps(q, f.run.id))).toMatchObject({
      resultReady: true,
    });

    const claimed = await claimNextJob(f.db, { workerId: "worker", now: f.clock.at });
    expect(claimed?.queue).toBe(JOB_KIND.runnerTurn);
    await f.db.run((q) =>
      holdRunnerTurnWaitSteps(q, claimed!, f.clock.at, RUNNER_TURN_WAIT_RECHECK_MS),
    );
    f.clock.at += 1_000;
    expect(await submit()).toEqual({ duplicate: true });
    expect((await turnWait(f.db, f.run.id))?.runAt).toBe(resultAt + RUNNER_TURN_WAIT_RECHECK_MS);
  } finally {
    await f.close();
  }
}, 30_000);

test("a question event makes the wait due and a progress event does not", async () => {
  const f = await runnerWorkFixture();
  try {
    const { command } = await f.admit(1);
    const { token } = await f.work.issueGrant({
      runnerId: f.runnerId,
      runId: f.run.id,
      commandId: command.id,
      generation: 1,
    });
    const event = (sequence: number, body: Parameters<typeof f.work.event>[0]["event"]) =>
      f.work.event({
        runnerId: f.runnerId,
        runId: f.run.id,
        generation: 1,
        sequence,
        token,
        event: body,
      });
    f.clock.at += 1_000;
    await event(1, { type: "progress", text: "Working" });
    expect((await turnWait(f.db, f.run.id))?.runAt).toBe(command.expiresAt);
    f.clock.at += 1_000;
    await event(2, { type: "question", text: "Which way?", options: ["Left", "Right"] });
    expect((await turnWait(f.db, f.run.id))?.runAt).toBe(f.clock.at);
    const asked = f.clock.at;
    f.clock.at += 1_000;
    await event(3, { type: "checkpoint", reason: "interval", sha: "c".repeat(40) });
    expect((await turnWait(f.db, f.run.id))?.runAt).toBe(asked);
  } finally {
    await f.close();
  }
}, 30_000);

test("a result that lands while the deadline holds the wait keeps it due", async () => {
  const f = await runnerWorkFixture();
  try {
    const { command, submit } = await f.admit(1);
    const deadline = command.expiresAt;
    const claimed = await claimNextJob(f.db, { workerId: "worker", now: deadline });
    expect(claimed?.queue).toBe(JOB_KIND.runnerTurn);
    expect(await submit()).toEqual({ duplicate: false });
    expect(
      await f.db.run((q) =>
        holdRunnerTurnWaitSteps(q, claimed!, deadline, RUNNER_TURN_WAIT_RECHECK_MS),
      ),
    ).toBe(true);
    const wait = await turnWait(f.db, f.run.id);
    expect(wait?.status).toBe("pending");
    expect(wait!.runAt).toBe(deadline + 1);
  } finally {
    await f.close();
  }
}, 30_000);

test("after a dropped notification and a killed owner, another worker takes the run over once", async () => {
  const f = await runnerWorkFixture();
  try {
    const dead = await registerInstance(f.db, {
      role: "worker",
      host: "gone-host",
      version: null,
      now: f.clock.at - 2 * INSTANCE_DEAD_MS,
    });
    await claimRun(f.db, f.run.id, dead.id);
    const { submit } = await f.admit(1);
    expect(await submit()).toEqual({ duplicate: false });

    await f.reopen();
    const live = await registerInstance(f.db, {
      role: "worker",
      host: "live-host",
      version: null,
      now: f.clock.at,
    });
    const clock = { now: () => f.clock.at, mono: () => f.clock.at };
    const jobs = new JobLoop(f.db, clock, { workerId: live.id, instanceId: live.id });
    let takeovers = 0;
    jobs.register(
      JOB_KIND.runnerTurn,
      runnerTurnWaitHandler(f.db, {
        now: clock.now,
        instanceId: live.id,
        takeOver: async (only) => {
          takeovers += 1;
          await takeOverGoneRuns(f.db, live.id, f.clock.at, { only });
        },
      }),
    );
    expect((await jobs.tick([JOB_KIND.runnerTurn]))?.queue).toBe(JOB_KIND.runnerTurn);
    expect(takeovers).toBe(1);
    expect(await runOwner(f.db, f.run.id)).toBe(live.id);
    const resumed = await resumes(f.db);
    expect(resumed).toHaveLength(1);
    expect(await turnWait(f.db, f.run.id)).toMatchObject({
      status: "pending",
      runAt: f.clock.at + RUNNER_TURN_WAIT_RECHECK_MS,
    });
    expect(await f.db.run((q) => runnerTurnWaitSteps(q, f.run.id))).toMatchObject({
      resultReady: true,
    });

    f.clock.at += RUNNER_TURN_WAIT_RECHECK_MS;
    expect((await jobs.tick([JOB_KIND.runnerTurn]))?.queue).toBe(JOB_KIND.runnerTurn);
    expect(takeovers).toBe(1);
    expect(await resumes(f.db)).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 30_000);

test("a takeover runs only while its wait claim is current and unexpired", async () => {
  const f = await runnerWorkFixture();
  try {
    const dead = await registerInstance(f.db, {
      role: "worker",
      host: "gone-host",
      version: null,
      now: f.clock.at - 2 * INSTANCE_DEAD_MS,
    });
    await claimRun(f.db, f.run.id, dead.id);
    const { submit } = await f.admit(1);
    expect(await submit()).toEqual({ duplicate: false });
    const live = await registerInstance(f.db, {
      role: "worker",
      host: "live-host",
      version: null,
      now: f.clock.at,
    });
    const stale = await claimNextJob(f.db, { workerId: "a", leaseMs: 1_000, now: f.clock.at });
    expect(stale?.queue).toBe(JOB_KIND.runnerTurn);
    f.clock.at += 1_001;
    const guard = (job: NonNullable<typeof stale>) => ({
      runId: f.run.id,
      guard: (q: Parameters<typeof runnerTurnWaitClaimedSteps>[0]) =>
        runnerTurnWaitClaimedSteps(q, job, f.clock.at),
    });
    await takeOverGoneRuns(f.db, live.id, f.clock.at, { only: guard(stale!) });
    expect(await runOwner(f.db, f.run.id)).toBe(dead.id);
    expect(await resumes(f.db)).toHaveLength(0);

    const current = await claimNextJob(f.db, { workerId: "b", now: f.clock.at });
    expect(current?.id).toBe(stale!.id);
    await takeOverGoneRuns(f.db, live.id, f.clock.at, { only: guard(stale!) });
    expect(await runOwner(f.db, f.run.id)).toBe(dead.id);
    await takeOverGoneRuns(f.db, live.id, f.clock.at, { only: guard(current!) });
    expect(await runOwner(f.db, f.run.id)).toBe(live.id);
    expect(await resumes(f.db)).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 30_000);

test("a due wait wakes the turn watching it in this process instead of taking it over", async () => {
  const f = await runnerWorkFixture();
  try {
    const self = await registerInstance(f.db, {
      role: "worker",
      host: "live-host",
      version: null,
      now: f.clock.at,
    });
    await claimRun(f.db, f.run.id, self.id);
    const { submit } = await f.admit(1);
    using watch = createRunWaker(f.db, 60_000).watch(f.run.id);
    const controller = new AbortController();
    const woken = watch.wait(60_000, controller.signal);
    await submit();
    let takeovers = 0;
    const clock = { now: () => f.clock.at, mono: () => f.clock.at };
    const jobs = new JobLoop(f.db, clock, { workerId: self.id });
    jobs.register(
      JOB_KIND.runnerTurn,
      runnerTurnWaitHandler(f.db, {
        now: clock.now,
        instanceId: self.id,
        takeOver: async () => {
          takeovers += 1;
        },
      }),
    );
    expect((await jobs.tick())?.queue).toBe(JOB_KIND.runnerTurn);
    await woken;
    expect(takeovers).toBe(0);
  } finally {
    await f.close();
  }
}, 30_000);

test("a late result, a cancelled wait and a lapsed lease cannot advance the current attempt", async () => {
  const f = await runnerWorkFixture();
  try {
    const first = await f.admit(1);
    f.clock.at += 60_001 + RUNNER_LEASE_GRACE_MS;
    const second = await f.admit(2);
    const before = await turnWait(f.db, f.run.id, 2);
    await expect(first.submit()).rejects.toThrow();
    expect((await turnWait(f.db, f.run.id, 2))?.runAt).toBe(before!.runAt);
    expect(
      await f.db.run((q) =>
        wakeRunnerTurnWaitSteps(
          q,
          { runId: f.run.id, generation: 1, commandId: first.command.id },
          f.clock.at,
        ),
      ),
    ).toBe(false);
    expect((await turnWait(f.db, f.run.id, 1))?.status).toBe("cancelled");

    f.clock.at = second.command.expiresAt;
    const stale = await claimNextJob(f.db, { workerId: "a", leaseMs: 1_000, now: f.clock.at });
    expect(stale?.jobKey).toBe(runnerTurnWaitKey(f.run.id, 2));
    f.clock.at += 1_001;
    const current = await claimNextJob(f.db, { workerId: "b", now: f.clock.at });
    expect(current?.id).toBe(stale!.id);
    expect(
      await f.db.run((q) =>
        holdRunnerTurnWaitSteps(q, stale!, f.clock.at, RUNNER_TURN_WAIT_RECHECK_MS),
      ),
    ).toBe(false);
    expect((await turnWait(f.db, f.run.id, 2))?.status).toBe("running");

    await f.work.enqueue({
      id: randomUUID(),
      runnerId: f.runnerId,
      workspaceId: f.workspaceId,
      issuedAt: f.clock.at,
      expiresAt: f.clock.at + 60_000,
      type: "cancel",
      runId: f.run.id,
      generation: 2,
    });
    expect((await turnWait(f.db, f.run.id, 2))?.status).toBe("cancelled");
    await expect(second.submit()).rejects.toThrow();
    expect(
      await f.db.run((q) =>
        holdRunnerTurnWaitSteps(q, current!, f.clock.at, RUNNER_TURN_WAIT_RECHECK_MS),
      ),
    ).toBe(false);
    expect((await turnWait(f.db, f.run.id, 2))?.status).toBe("cancelled");
  } finally {
    await f.close();
  }
}, 30_000);

async function lostSealedRun(f: Awaited<ReturnType<typeof runnerWorkFixture>>) {
  const dead = await registerInstance(f.db, {
    role: "worker",
    host: "gone-host",
    version: null,
    now: f.clock.at - 2 * INSTANCE_DEAD_MS,
  });
  await claimRun(f.db, f.run.id, dead.id);
  const admitted = await f.admit(1);
  await f.db.transaction(function* (q) {
    yield* q.exec(q.orm.execute(sql`SET LOCAL session_replication_role = replica`));
    yield* q.exec(
      q.orm.insert(q.t.runBundle).values({
        id: "sealed",
        workspaceId: f.workspaceId,
        repository: "fixture/repository",
        runId: f.run.id,
        itemId: f.item.id,
        commandId: admitted.command.id,
        generation: 1,
        kind: "candidate",
        sequence: 0,
        status: "ready",
        reservedAt: f.clock.at,
        baseSha: "a".repeat(40),
        candidateSha: "b".repeat(40),
        outcome: { stopReason: "end_turn" },
        createdAt: f.clock.at,
        readyAt: f.clock.at,
      }),
    );
    yield* q.exec(
      q.orm
        .update(q.t.workItem)
        .set({ state: "running", recoveryAttempts: 1, resumedAt: f.clock.at })
        .where(eq(q.t.workItem.id, f.item.id)),
    );
    yield* q.exec(
      q.orm.update(q.t.runnerWork).set({ leaseUntil: 0 }).where(eq(q.t.runnerWork.runId, f.run.id)),
    );
  });
  const live = await registerInstance(f.db, {
    role: "worker",
    host: "live-host",
    version: null,
    now: f.clock.at,
  });
  return { ...admitted, live };
}

const recoveryKey = (runId: string) => `${PUBLICATION_RECOVERY_JOB}:${runId}:1`;

test("a takeover keeps a run whose sealed candidate Paws is publishing, without spending a restart", async () => {
  const f = await runnerWorkFixture();
  try {
    const { live } = await lostSealedRun(f);
    expect(await takeOverGoneRuns(f.db, live.id, f.clock.at)).toEqual([
      expect.objectContaining({ type: "resume", reattach: true }),
    ]);
    expect(await getWorkItem(f.db, f.item.id)).toMatchObject({
      state: "running",
      recoveryAttempts: 1,
    });
    expect((await getRun(f.db, f.run.id))?.status).toBe("active");
    const recoveries = (await listJobs(f.db)).filter(
      (job) => job.queue === PUBLICATION_RECOVERY_JOB,
    );
    expect(recoveries.map((job) => job.jobKey)).toEqual([recoveryKey(f.run.id)]);
    expect((await resumes(f.db)).map((job) => job.payload)).toEqual([
      expect.objectContaining({ itemId: f.item.id, reason: "process_restart" }),
    ]);
    expect((await listJobs(f.db)).some((job) => job.queue === "item.ask")).toBe(false);
  } finally {
    await f.close();
  }
}, 30_000);

test("a published result the stopped worker finished but never applied is attached to again", async () => {
  const f = await runnerWorkFixture();
  try {
    const { live, command, result } = await lostSealedRun(f);
    expect(
      await f.db.transaction((q) =>
        attachableRunnerWorkCommandSteps(q, f.run.id, f.clock.at, f.clock.at),
      ),
    ).toBeDefined();
    await f.db.transaction((q) =>
      recordRunnerResultSteps(q, {
        runnerId: f.runnerId,
        runId: f.run.id,
        generation: 1,
        command,
        result,
        payload: JSON.stringify(result),
        at: f.clock.at,
      }),
    );
    await f.work.finish(f.run.id, 1);
    expect((await listJobs(f.db)).find((job) => job.jobKey === recoveryKey(f.run.id))?.status).toBe(
      "pending",
    );

    expect(await takeOverGoneRuns(f.db, live.id, f.clock.at)).toEqual([
      expect.objectContaining({ type: "resume", reattach: true }),
    ]);
    expect((await getWorkItem(f.db, f.item.id))?.state).toBe("running");
    const seen = await f.db.transaction((q) =>
      attachableRunnerWorkCommandSteps(q, f.run.id, f.clock.at, f.clock.at),
    );
    const endedAt = seen?.endedAt ?? null;
    expect(seen?.generation).toBe(1);
    expect(endedAt).not.toBeNull();
    expect(
      await f.db.transaction((q) =>
        attachableRunnerWorkCommandSteps(q, f.run.id, f.clock.at, f.clock.at, endedAt! - 1),
      ),
    ).toBeUndefined();
    const attached = await f.db.transaction((q) =>
      attachableRunnerWorkCommandSteps(q, f.run.id, f.clock.at, f.clock.at, endedAt),
    );
    expect(attached).toMatchObject({ generation: 1, endedAt: null });
    expect((await f.results.read(f.run.id, 1, command.id))?.candidateSha).toBe("b".repeat(40));
    await f.work.finish(f.run.id, 1);

    await f.db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.workItem)
          .set({ state: "verifying" })
          .where(eq(q.t.workItem.id, f.item.id)),
      ),
    );
    expect(
      await f.db.transaction((q) =>
        attachableRunnerWorkCommandSteps(q, f.run.id, f.clock.at, f.clock.at),
      ),
    ).toBeUndefined();
  } finally {
    await f.close();
  }
}, 30_000);

test("a resume for a run whose sealed candidate Paws is publishing skips its issue VM wait", async () => {
  const f = await runnerWorkFixture();
  try {
    await lostSealedRun(f);
    const asked: string[] = [];
    const state = { store: f.db, options: {}, now: () => f.clock.at } as IssueVmPlacementState;
    const item = (await getWorkItem(f.db, f.item.id))!;
    const prepared = await prepareIssueVm(state, item, (_q, itemId) =>
      syncSteps(() => {
        asked.push(itemId);
        return { wait: "Waiting for its issue VM runner to come online" };
      }),
    );
    expect(prepared).toBeNull();
    expect(asked).toEqual([]);
    expect((await getRun(f.db, f.run.id))?.status).toBe("active");
  } finally {
    await f.close();
  }
}, 30_000);

test("a halted run's ended work is not reopened for its recorded result", async () => {
  const f = await runnerWorkFixture();
  try {
    const { command, result } = await lostSealedRun(f);
    await f.db.transaction((q) =>
      attachableRunnerWorkCommandSteps(q, f.run.id, f.clock.at, f.clock.at),
    );
    await f.db.transaction((q) =>
      recordRunnerResultSteps(q, {
        runnerId: f.runnerId,
        runId: f.run.id,
        generation: 1,
        command,
        result,
        payload: JSON.stringify(result),
        at: f.clock.at,
      }),
    );
    await f.work.finish(f.run.id, 1);
    const seen = await f.db.transaction((q) =>
      attachableRunnerWorkCommandSteps(q, f.run.id, f.clock.at, f.clock.at),
    );
    const endedAt = seen?.endedAt ?? null;
    expect(endedAt).not.toBeNull();
    await f.db.run((q) =>
      q.exec(q.orm.update(q.t.run).set({ status: "ended" }).where(eq(q.t.run.id, f.run.id))),
    );
    expect(
      await f.db.transaction((q) =>
        attachableRunnerWorkCommandSteps(q, f.run.id, f.clock.at, f.clock.at, endedAt),
      ),
    ).toBeUndefined();
    const work = await f.db.run((q) =>
      q.one(
        q.orm
          .select({ endedAt: q.t.runnerWork.endedAt })
          .from(q.t.runnerWork)
          .where(eq(q.t.runnerWork.runId, f.run.id)),
      ),
    );
    expect(work?.endedAt).toBe(endedAt);
  } finally {
    await f.close();
  }
}, 30_000);
