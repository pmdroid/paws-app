import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { JOB_KIND } from "../src/core";
import {
  claimRun,
  enqueueJob,
  EXECUTION_ENDED_QUEUE,
  finishRunnerWorkSteps,
  getWorkItem,
  insertRunnerResultSteps,
  itemTurnSteps,
  INSTANCE_DEAD_MS,
  JobLoop,
  listJobs,
  PUBLISH_BUNDLE_JOB,
  publicationHeldWorkSteps,
  registerInstance,
  reopenPublishedRunnerWorkSteps,
  whileJobSlotReleased,
  runOwner,
  takeOverGoneRuns,
  runnerResultForCommandSteps,
  type Db,
} from "../src/db";
import { RUNNER_LEASE_GRACE_MS } from "../src/runner-protocol";
import { createRunnerKind, registerExecutions } from "../src/executions";
import { seed } from "./pglite-fixtures";
import { runnerWorkFixture } from "./runner-work-fixture";
import { waitFor } from "./wait-for";

const resumes = async (db: Db) =>
  (await listJobs(db)).filter((job) => job.queue === JOB_KIND.resume);

async function turnEnds(f: Awaited<ReturnType<typeof runnerWorkFixture>>, self: string) {
  const clock = { now: () => f.clock.at, mono: () => f.clock.at };
  const jobs = new JobLoop(f.db, clock, { workerId: self, instanceId: self });
  const taken: string[] = [];
  const runner = createRunnerKind({
    store: f.db,
    work: async () => null,
    takeOver: async (runId) => {
      taken.push(runId);
      await takeOverGoneRuns(f.db, self, f.clock.at, { only: runId });
    },
    now: clock.now,
  });
  await registerExecutions(f.db, jobs, clock, { runner }, new AbortController().signal);
  return { jobs, taken };
}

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
    const { command, submit } = await f.admit(1);
    const at = { runId: f.run.id, generation: 1 };
    expect(await submit()).toEqual({ duplicate: false });

    await f.reopen();
    const live = await registerInstance(f.db, {
      role: "worker",
      host: "live-host",
      version: null,
      now: f.clock.at,
    });
    const { jobs, taken } = await turnEnds(f, live.id);
    expect((await jobs.tick([EXECUTION_ENDED_QUEUE]))?.queue).toBe(EXECUTION_ENDED_QUEUE);
    expect(taken).toEqual([f.run.id]);
    expect(await runOwner(f.db, f.run.id)).toBe(live.id);
    expect(await resumes(f.db)).toHaveLength(1);
    expect(await f.db.run((q) => runnerResultForCommandSteps(q, at, command.id))).not.toBeNull();

    await takeOverGoneRuns(f.db, live.id, f.clock.at, { only: f.run.id });
    expect(await resumes(f.db)).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 30_000);

test("a takeover of lost work with a sealed candidate re-attaches and schedules its publication", async () => {
  const f = await runnerWorkFixture();
  try {
    const dead = await registerInstance(f.db, {
      role: "worker",
      host: "gone-host",
      version: null,
      now: f.clock.at - 2 * INSTANCE_DEAD_MS,
    });
    await claimRun(f.db, f.run.id, dead.id);
    const { command } = await f.admit(1);
    await seed(f.db, (q) =>
      q.orm.insert(q.t.runBundle).values({
        ...{ id: "bundle", workspaceId: f.workspaceId, repository: "fixture/repository" },
        ...{ runId: f.run.id, itemId: f.item.id, commandId: command.id, generation: 1 },
        ...{ kind: "candidate", sequence: 0, status: "ready", reservedAt: f.clock.at },
        ...{ createdAt: f.clock.at, readyAt: f.clock.at, outcome: { stopReason: "end_turn" } },
      }),
    );
    f.clock.at = command.expiresAt + RUNNER_LEASE_GRACE_MS + 1;
    const live = await registerInstance(f.db, {
      role: "worker",
      host: "live-host",
      version: null,
      now: f.clock.at,
    });
    const decisions = await takeOverGoneRuns(f.db, live.id, f.clock.at);
    expect(decisions).toEqual([expect.objectContaining({ type: "resume", reattach: true })]);
    expect(await runOwner(f.db, f.run.id)).toBe(live.id);
    expect(await getWorkItem(f.db, f.item.id)).toMatchObject({
      state: "running",
      recoveryAttempts: 0,
    });
    const recoveries = (await listJobs(f.db)).filter((j) => j.queue === PUBLISH_BUNDLE_JOB);
    expect(recoveries.map((j) => j.jobKey)).toEqual([`${PUBLISH_BUNDLE_JOB}:${f.run.id}:1`]);
  } finally {
    await f.close();
  }
}, 30_000);

test("the publication hold is read-only, spares a runner within its lease, and reopens ended work once", async () => {
  const f = await runnerWorkFixture();
  try {
    const { command, result } = await f.admit(1);
    await seed(f.db, (q) =>
      q.orm.insert(q.t.runBundle).values({
        ...{ id: "bundle", workspaceId: f.workspaceId, repository: "fixture/repository" },
        ...{ runId: f.run.id, itemId: f.item.id, commandId: command.id, generation: 1 },
        ...{ kind: "candidate", sequence: 0, status: "ready", reservedAt: f.clock.at },
        ...{ createdAt: f.clock.at, readyAt: f.clock.at, outcome: { stopReason: "end_turn" } },
      }),
    );
    const held = () => f.db.run((q) => publicationHeldWorkSteps(q, f.run.id, f.clock.at));
    const grants = () => f.db.run((q) => q.all(q.orm.select().from(q.t.runnerWorkGrant)));
    const recoveries = async () =>
      (await listJobs(f.db)).filter((j) => j.queue === PUBLISH_BUNDLE_JOB);
    expect(await held()).toBeNull();
    f.clock.at = command.expiresAt + RUNNER_LEASE_GRACE_MS + 1;
    expect(await held()).toMatchObject({ generation: 1, endedAt: null });
    expect(await grants()).toHaveLength(1);
    expect(await recoveries()).toEqual([]);

    const payload = JSON.stringify(result);
    const row = { runId: f.run.id, generation: 1, commandId: command.id, receivedAt: f.clock.at };
    await f.db.transaction((q) => insertRunnerResultSteps(q, { ...row, payload }));
    await f.db.transaction((q) => finishRunnerWorkSteps(q, f.run.id, 1, f.clock.at));
    expect(await held()).toBeNull();
    await seed(f.db, (q) =>
      q.orm
        .update(q.t.runnerWork)
        .set({ lostAt: f.clock.at })
        .where(eq(q.t.runnerWork.runId, f.run.id)),
    );
    const ended = (await held())!;
    expect(ended).toMatchObject({ endedAt: f.clock.at, teardownConfirmedAt: f.clock.at });
    const marks = { endedAt: ended.endedAt!, teardownConfirmedAt: ended.teardownConfirmedAt };
    const reopen = () =>
      f.db.transaction((q) => reopenPublishedRunnerWorkSteps(q, f.run.id, 1, marks));
    await seed(f.db, (q) =>
      q.orm.update(q.t.workItem).set({ cancelRequested: 1 }).where(eq(q.t.workItem.id, f.item.id)),
    );
    expect(await reopen()).toBe(false);
    await seed(f.db, (q) =>
      q.orm.update(q.t.workItem).set({ cancelRequested: 0 }).where(eq(q.t.workItem.id, f.item.id)),
    );
    expect(await reopen()).toBe(true);
    expect(await reopen()).toBe(false);
    expect(await held()).toMatchObject({ endedAt: null, teardownConfirmedAt: null });
    expect(await recoveries()).toEqual([]);
  } finally {
    await f.close();
  }
}, 30_000);

test("the end of a turn wakes the job of the item that follows it instead of taking the run over", async () => {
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
    const turn = (await f.db.run((q) => itemTurnSteps(q, f.item.id)))!;
    const follower = await enqueueJob(f.db, {
      queue: JOB_KIND.resume,
      jobKey: "follower",
      payload: {
        ...{ itemId: f.item.id, waitsFor: [turn.id] },
        follows: { execution: turn.id, kept: {} },
      },
      runAt: f.clock.at + 3_600_000,
    });
    await submit();
    const { jobs, taken } = await turnEnds(f, self.id);
    expect((await jobs.tick([EXECUTION_ENDED_QUEUE]))?.queue).toBe(EXECUTION_ENDED_QUEUE);
    const woken = (await listJobs(f.db)).find((job) => job.id === follower)!;
    expect(woken.runAt).toBeLessThanOrEqual(f.clock.at);
    expect(taken).toEqual([]);
  } finally {
    await f.close();
  }
}, 30_000);
