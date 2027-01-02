import { placeAllWork } from "./place-work";
import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { FakeClock, type Work } from "../src/core";
import {
  beginExecutionSteps,
  cancelItemExecutionsSteps,
  claimNextJobSteps,
  closeExpiredRunnerLeases,
  driveItemSteps,
  EXECUTION_ENDED_QUEUE,
  EXECUTION_EVENT_QUEUE,
  executionSteps,
  EXECUTION_QUEUE,
  getWorkItem,
  haltSteps,
  heldTurnSteps,
  holdForSendingSteps,
  holdTurnSteps,
  insertRunSteps,
  followedTurnSteps,
  itemTurnSteps,
  JobLoop,
  loseActiveItemRunsSteps,
  markRunSteps,
  repairExecutionsSteps,
  runnerWorkAssignmentSteps,
  setCurrentRunSteps,
  setRunnerWorkCursorSteps,
  TURN_TIME_LIMIT,
  turnAtLimitSteps,
  turnLimitAtSteps,
  turnStoppedSteps,
} from "../src/db";
import { createTurnStop } from "../src/runner-backend/stop";
import { RUNNER_LEASE_GRACE_MS, type RunnerEvent } from "../src/runner-protocol";
import { seed } from "./pglite-fixtures";
import { runnerWorkFixture } from "./runner-work-fixture";
import { waitFor } from "./wait-for";

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const fixture of open.splice(0)) await fixture.close();
});

const sha = "c".repeat(40);
const TURN_MS = 180_000;
const SAVE_MS = 120_000;

async function setup() {
  const fixture = await runnerWorkFixture();
  open.push(fixture);
  const { clock, runnerId, run, item } = fixture;
  const now = () => clock.at;
  const at = {
    turn: () => fixture.db.run((q) => itemTurnSteps(q, item.id)),
    work: () => fixture.db.run((q) => runnerWorkAssignmentSteps(q, run.id)),
    saved: async () => (await getWorkItem(fixture.db, item.id))?.checkpoint?.wipCommit,
    sent: () =>
      fixture.db.run(function* (q) {
        const { runnerCommand: c } = q.t;
        const rows = yield* q.all(
          q.orm.select({ kind: c.kind }).from(c).where(eq(c.runId, run.id)).orderBy(c.ordinal),
        );
        return rows.map(({ kind }) => kind);
      }),
  };
  /* Why: Stands for any control plane that is still alive. It knows only what the database holds. */
  const otherPlane = () =>
    fixture.db.transaction(function* (q) {
      const job = yield* claimNextJobSteps(q, {
        ...{ now: now(), queues: [EXECUTION_QUEUE], leaseMs: 30_000, workerId: "other" },
      });
      if (!job) return false;
      yield* beginExecutionSteps(q, job, (job.payload as { execution: string }).execution, now());
      return true;
    });
  let sequence = 0;
  async function started(generation = 1) {
    const turn = await fixture.admit(generation);
    sequence = 0;
    await fixture.work.acknowledge(runnerId, turn.command.id);
    await beat([generation]);
    return turn;
  }
  const beat = (generations: number[]) => {
    const running = generations.map((generation) => ({ runId: run.id, generation }));
    return fixture.work.heartbeat(runnerId, {}, undefined, undefined, running);
  };
  /* Why: A runner renews its lease all the time, so a jump of the clock has to do the same. */
  async function pass(ms: number, generation = 1) {
    for (const end = clock.at + ms; clock.at < end;) {
      clock.at = Math.min(end, clock.at + 20_000);
      await beat([generation]);
    }
  }
  async function report(command: { id: string; generation: number }, event: RunnerEvent) {
    const { generation } = command;
    const work = { runnerId, runId: run.id, generation };
    const { token } = await fixture.work.issueGrant({ ...work, commandId: command.id });
    await fixture.work.event({ ...work, token, sequence: ++sequence, event });
  }
  return { ...fixture, now, ...at, otherPlane, started, beat, pass, report, fixture };
}

const workIn = (where: "slot" | "agent" | "resume"): Work => ({
  state: where === "resume" ? "paused" : "running",
  at: { step: "implement", turnWaits: where === "slot", interrupted: false },
});

test("a turn is an open execution of its item until the runner answers, and the item's job closes the machine", async () => {
  const { fixture, turn, work, started, run, item, clock } = await setup();
  const { command, submit } = await started();
  expect(await turn()).toMatchObject({
    ...{ kind: "runner", key: `turn:${item.id}`, number: 1, state: "away" },
    ...{ dispatchId: command.id, deadlineAt: clock.at + TURN_MS, changes: false },
    input: { runId: run.id, profile: { agent: "codex", model: "scripted" }, account: null },
  });
  await submit();
  expect(await turn()).toMatchObject({
    ...{ state: "done", reason: null },
    result: { runId: run.id, generation: 1, commandId: command.id },
  });
  expect((await work())?.endedAt).toBeNull();
  await fixture.work.finish(run.id, 1);
  expect((await turn())?.number).toBe(1);
});

test("a turn that waits an hour for its slot still gets its whole time, and nothing ends it meanwhile", async () => {
  const { fixture, turn, started, otherPlane, item, clock, now } = await setup();
  await placeAllWork(fixture.db, "running");
  const hold = (where: "slot" | "agent") =>
    fixture.db.transaction((q) => holdTurnSteps(q, item.id, workIn(where), now()));
  await hold("slot");
  const waiting = await fixture.db.run((q) => heldTurnSteps(q, item.id));
  expect(waiting).toMatchObject({ state: "waiting", deadlineAt: null, dispatchId: null });
  clock.at += 60 * 60_000;
  expect(await otherPlane()).toBe(false);
  expect(await fixture.db.run((q) => repairExecutionsSteps(q, now()))).toBe(0);
  await hold("agent");
  const { command } = await started();
  expect(await turn()).toMatchObject({
    ...{ id: waiting!.id, number: 1, state: "away", dispatchId: command.id },
    ...{ limitMs: TURN_MS, deadlineAt: command.issuedAt + TURN_MS },
  });
});

test("two control planes that start the same work open one turn, and that one alone gets a command", async () => {
  const { fixture, started, item, now } = await setup();
  await placeAllWork(fixture.db, "running");
  const turns = () =>
    fixture.db.run(function* (q) {
      const { execution: e } = q.t;
      const { id, state } = e;
      return yield* q.all(
        q.orm
          .select({ id, state })
          .from(e)
          .where(eq(e.key, `turn:${item.id}`)),
      );
    });
  const hold = (where: "slot" | "agent") =>
    fixture.db.transaction((q) => holdTurnSteps(q, item.id, workIn(where), now()));
  await Promise.all([hold("slot"), hold("slot")]);
  const [one, ...others] = await turns();
  expect([one!.state, others]).toEqual(["waiting", []]);
  await Promise.all([hold("agent"), hold("agent")]);
  await started();
  await hold("agent");
  expect(await turns()).toEqual([{ id: one!.id, state: "away" }]);
  const again = fixture.db.transaction((q) =>
    holdForSendingSteps(
      q,
      {
        ...{ workspaceId: fixture.workspaceId, team: null, kind: "runner" },
        ...{ key: `turn:${item.id}`, input: {}, changes: false, limitMs: 1, allowedBy: null },
      },
      now(),
    ),
  );
  await expect(again).rejects.toThrow("still open");
});

test("work that stops before its turn lets go of it without waking anybody", async () => {
  const { fixture, item, now } = await setup();
  await placeAllWork(fixture.db, "running");
  const hold = (where: "slot" | "resume") =>
    fixture.db.transaction((q) => holdTurnSteps(q, item.id, workIn(where), now()));
  await hold("slot");
  const held = await fixture.db.run((q) => heldTurnSteps(q, item.id));
  await hold("resume");
  expect(await fixture.db.run((q) => executionSteps(q, held!.id))).toMatchObject({
    ...{ state: "cancelled", reason: "The work stopped before this turn." },
  });
  const wakes = () =>
    fixture.db.transaction((q) =>
      claimNextJobSteps(q, {
        ...{ now: now(), queues: [EXECUTION_ENDED_QUEUE], leaseMs: 30_000, workerId: "other" },
      }),
    );
  expect(await wakes()).toBeNull();
  expect(await fixture.db.run((q) => repairExecutionsSteps(q, now()))).toBe(0);
  expect(await wakes()).toBeNull();
});

test("the next command of the run is the next number, which says why the one before ended", async () => {
  const { fixture, turn, started, run, runnerId, workspaceId, now } = await setup();
  await started();
  const first = await turn();
  await fixture.db.transaction((q) =>
    fixture.work.enqueueSteps(q, {
      ...{ id: crypto.randomUUID(), type: "cancel", runId: run.id, runnerId, workspaceId },
      ...{ generation: 1, issuedAt: now(), expiresAt: now() + 60_000 },
    }),
  );
  const ended = await turn();
  expect(ended).toMatchObject({ id: first!.id, state: "cancelled" });
  const followed = (id: string) => fixture.db.run((q) => followedTurnSteps(q, fixture.item.id, id));
  expect(await followed(first!.id)).toMatchObject({ issuedAt: first!.createdAt });
  const [cancel] = (await fixture.work.commands(runnerId)).filter(
    ({ payload }) => payload.type === "cancel",
  );
  const commandId = cancel!.payload.id;
  const gone = [{ runId: run.id, generation: 1, commandId }];
  await fixture.work.acknowledge(runnerId, commandId);
  await fixture.work.heartbeat(runnerId, {}, undefined, undefined, [], gone);
  await started(2);
  expect(await turn()).toMatchObject({
    ...{ number: 2, state: "away" },
    input: { after: { execution: first!.id, reason: ended!.reason } },
  });
  expect(await followed(first!.id)).toBeNull();
  expect(await followed((await turn())!.id)).not.toBeNull();
});

test("a control plane that dies before the command is saved leaves no turn behind", async () => {
  const { fixture, turn, work, sent, runCommand } = await setup();
  const dies = fixture.db.transaction((q) =>
    fixture.work.assignSteps(q, runCommand(1), false, () => {
      throw new Error("The control plane died.");
    }),
  );
  await expect(dies).rejects.toThrow("died");
  expect([await turn(), await work(), await sent()]).toEqual([null, null, []]);
  await fixture.admit(1);
  expect(await turn()).toMatchObject({ number: 1, state: "away" });
});

test("the turn's own job stops it at its limit when its control plane is gone, and saves the last commit first", async () => {
  const { turn, work, sent, saved, started, pass, report, otherPlane, db, item, run } =
    await setup();
  const { command } = await started();
  await pass(TURN_MS - 1);
  expect(await otherPlane()).toBe(false);
  await pass(1);
  expect(await otherPlane()).toBe(true);
  expect(await turn()).toMatchObject({ state: "stopping", reason: TURN_TIME_LIMIT, endedAt: null });
  expect((await work())?.endedAt).toBeNull();
  expect(await sent()).toEqual(["run", "checkpoint"]);
  await report(command, { type: "checkpoint", reason: "stop", sha });
  expect(await turn()).toMatchObject({ state: "cancelled", reason: TURN_TIME_LIMIT });
  expect(await saved()).toBe(sha);
  expect(await sent()).toEqual(["run", "checkpoint", "cancel"]);
  expect((await work())?.endedAt).not.toBeNull();
  expect(await db.run((q) => turnAtLimitSteps(q, item.id, run.id))).toBe(command.id);
  /* Invariant: Nobody let go of it, so whoever follows the turn decides what happens next. */
  const { id } = (await turn())!;
  expect(await db.run((q) => turnStoppedSteps(q, id))).toBeNull();
});

test("a stop that joins a turn at its time limit keeps the time limit as the reason", async () => {
  const { started, pass, otherPlane, turn, db, item, run, clock } = await setup();
  const { command } = await started();
  await pass(TURN_MS);
  expect(await otherPlane()).toBe(true);
  const { deadlineAt } = (await turn())!;
  const waits = Promise.withResolvers<void>();
  let looks = 0;
  const stop = createTurnStop({
    ...{ store: db, pollIntervalMs: 5 },
    now() {
      if (++looks === 2) waits.resolve();
      return clock.at;
    },
  });
  const stopped = stop(run.id, "Paws stopped the work.");
  await waits.promise;
  expect(await turn()).toMatchObject({ state: "stopping", reason: TURN_TIME_LIMIT });
  clock.at = deadlineAt!;
  await stopped;
  expect(await turn()).toMatchObject({ state: "cancelled", reason: TURN_TIME_LIMIT });
  expect(await db.run((q) => turnAtLimitSteps(q, item.id, run.id))).toBe(command.id);
});

test("whoever waits for a stop can leave, and the turn still stops", async () => {
  const { started, turn, db, run, now } = await setup();
  await started();
  const left = new AbortController();
  const stop = createTurnStop({ store: db, now, pollIntervalMs: 60_000 });
  const stopped = stop(run.id, "Paws stopped the work.", db, left.signal);
  await waitFor(async () => (await turn())?.state === "stopping");
  left.abort();
  await stopped;
  expect(await turn()).toMatchObject({ state: "stopping", reason: "Paws stopped the work." });
});

test("a command that outlived Paws for too long is not asked to save its work any more", async () => {
  const { started, pass, clock, turn, sent, otherPlane } = await setup();
  const { command } = await started();
  await pass(command.expiresAt - clock.at - 1_000);
  clock.at = command.expiresAt + 1;
  expect(await turn()).toMatchObject({ state: "away" });
  expect(await otherPlane()).toBe(true);
  expect(await turn()).toMatchObject({ state: "cancelled", reason: TURN_TIME_LIMIT });
  expect(await sent()).not.toContain("checkpoint");
});

test("a control plane that dies while a turn stops leaves the end to the turn's own job", async () => {
  const { fixture, turn, work, sent, started, pass, otherPlane, run, now, db } = await setup();
  await started();
  const dead = createTurnStop({
    store: fixture.db,
    now: () => now(),
    pollIntervalMs: 60_000_000,
  });
  void dead(run.id, "stopped by a person");
  await waitFor(async () => (await turn())?.state === "stopping");
  await pass(SAVE_MS - 1);
  expect(await otherPlane()).toBe(false);
  await db.run((q) => q.exec(q.orm.delete(q.t.job).where(eq(q.t.job.queue, EXECUTION_QUEUE))));
  await db.run((q) => repairExecutionsSteps(q, now()));
  expect(await otherPlane()).toBe(false);
  await pass(1);
  expect(await otherPlane()).toBe(true);
  expect(await turn()).toMatchObject({ state: "cancelled", reason: "stopped by a person" });
  expect(await sent()).toEqual(["run", "checkpoint", "cancel"]);
  expect((await work())?.endedAt).not.toBeNull();
});

test("a stop long before the limit waits only for the last commit, also when its control plane is gone", async () => {
  const { turn, sent, started, pass, otherPlane, db, item, now } = await setup();
  await started();
  await db.transaction((q) => cancelItemExecutionsSteps(q, item.id, "paused", now()));
  expect(await turn()).toMatchObject({ state: "stopping", reason: "paused" });
  await pass(SAVE_MS - 1);
  expect(await otherPlane()).toBe(false);
  await pass(1);
  expect(await otherPlane()).toBe(true);
  expect(await turn()).toMatchObject({ state: "cancelled", reason: "paused" });
  expect(await sent()).toEqual(["run", "checkpoint", "cancel"]);
});

test("a control plane that dies between the answer and the end leaves the answer to the next one", async () => {
  const { fixture, turn, sent, started, run, pass, otherPlane } = await setup();
  const { command, submit, result } = await started();
  await submit();
  await pass(TURN_MS + SAVE_MS + 60_000);
  expect(await otherPlane()).toBe(false);
  await fixture.reopen();
  expect(await fixture.results.read(run.id, 1, command.id)).toMatchObject({
    candidateSha: result.candidateSha!,
  });
  await fixture.work.finish(run.id, 1);
  expect(await turn()).toMatchObject({ state: "done" });
  expect(await sent()).toEqual(["run"]);
});

test("halting an item lets its turn save the last commit, and nothing after that", async () => {
  const { turn, saved, sent, started, report, db, item, now } = await setup();
  const { command } = await started();
  await seed(db, (q) => q.orm.update(q.t.workItem).set({ cancelRequested: 1 }));
  const current = await getWorkItem(db, item.id);
  await db.transaction((q) => haltSteps(q, current!, now()));
  expect(await turn()).toMatchObject({ state: "stopping", reason: "The work was stopped." });
  await report(command, { type: "checkpoint", reason: "stop", sha });
  expect(await saved()).toBe(sha);
  expect(await turn()).toMatchObject({ state: "cancelled", reason: "The work was stopped." });
  expect(await sent()).toEqual(["run", "checkpoint", "cancel"]);
  await expect(
    report(command, { type: "checkpoint", reason: "stop", sha: "d".repeat(40) }),
  ).rejects.toThrow();
});

test("an answer that comes while a turn stops is kept, and the turn still ends as stopped", async () => {
  const { fixture, turn, started, db, item, now, run } = await setup();
  const { command, submit } = await started();
  await db.transaction((q) => cancelItemExecutionsSteps(q, item.id, "paused", now()));
  await submit();
  expect(await turn()).toMatchObject({ state: "cancelled", reason: "paused" });
  expect(await fixture.results.read(run.id, 1, command.id)).not.toBeNull();
});

test("a runner that never took the command is cancelled at once", async () => {
  const { fixture, turn, sent, db, item, now } = await setup();
  await fixture.admit(1);
  await db.transaction((q) => cancelItemExecutionsSteps(q, item.id, "paused", now()));
  expect(await turn()).toMatchObject({ state: "cancelled", reason: "paused" });
  expect(await sent()).toEqual(["run", "cancel"]);
});

test("what a turn has read of its events never goes back, and the next command begins at the start", async () => {
  const { db, started, run, clock } = await setup();
  await started();
  const read = () =>
    db.run(function* (q) {
      const { runnerWork: w } = q.t;
      const row = yield* q.one(
        q.orm.select({ read: w.consumedSequence }).from(w).where(eq(w.runId, run.id)),
      );
      return row?.read;
    });
  await db.run((q) => setRunnerWorkCursorSteps(q, run.id, 1, 6));
  await db.run((q) => setRunnerWorkCursorSteps(q, run.id, 1, 2));
  await db.run((q) => setRunnerWorkCursorSteps(q, run.id, 1, 4));
  expect(await read()).toBe(6);
  await db.run((q) => setRunnerWorkCursorSteps(q, run.id, 1, 9));
  expect(await read()).toBe(9);
  clock.at += 60_001 + RUNNER_LEASE_GRACE_MS;
  await started(2);
  await db.run((q) => setRunnerWorkCursorSteps(q, run.id, 1, 9));
  expect(await read()).toBe(0);
});

test("only the control plane that follows a turn answers its tool calls and progress", async () => {
  const { fixture, started, report, now } = await setup();
  const { command } = await started();
  await report(command, { type: "tool", name: "notebook", arguments: { notebook: "repository" } });
  await report(command, { type: "progress", text: "Half way." });
  const jobs = new JobLoop(fixture.db, new FakeClock(now()));
  jobs.register(EXECUTION_EVENT_QUEUE, () => Promise.reject(new Error("This is for reviewers.")));
  expect(await jobs.tick([EXECUTION_EVENT_QUEUE])).toBeNull();
});

test("a control plane that starts later knows when the turn reaches its limit, also while it stops", async () => {
  const { fixture, db, turn, started, run, item, now, clock } = await setup();
  const limitAt = clock.at + TURN_MS;
  await started();
  expect(await db.run((q) => turnLimitAtSteps(q, run.id))).toBe(limitAt);
  await db.transaction((q) => cancelItemExecutionsSteps(q, item.id, "paused", now()));
  expect(await turn()).toMatchObject({ state: "stopping" });
  await fixture.reopen();
  expect(await fixture.db.run((q) => turnLimitAtSteps(q, run.id))).toBe(limitAt);
});

test("another run that takes the item ends the turn of the one before", async () => {
  const { fixture, turn, work, started, report, db, item, now } = await setup();
  const { command } = await started();
  const first = (await turn())!;
  const next = await db.transaction(function* (q) {
    const run = yield* insertRunSteps(q, { itemId: item.id, now: now() });
    yield* setCurrentRunSteps(q, item.id, run.id, now());
    return run;
  });
  expect(await turn()).toMatchObject({ state: "cancelled" });
  expect((await work())?.endedAt).not.toBeNull();
  await expect(report(command, { type: "progress", text: "late" })).rejects.toThrow();
  const gone = [{ runId: command.runId, generation: 1, commandId: command.id }];
  await fixture.work.heartbeat(command.runnerId, {}, undefined, undefined, [], gone);
  await fixture.work.assign({ ...fixture.runCommand(1), runId: next.id });
  const second = (await turn())!;
  expect(second).toMatchObject({ number: 2, state: "away", input: { runId: next.id } });
  const followed = (id: string) => db.run((q) => followedTurnSteps(q, item.id, id));
  expect(await followed(first.id)).toBeNull();
  expect(await followed(second.id)).not.toBeNull();
});

test("a turn whose runner is gone fails once its lease is over", async () => {
  const { turn, work, started, db, clock, run } = await setup();
  await started();
  clock.at += 600_000;
  expect(await closeExpiredRunnerLeases(db, clock.at)).toEqual([run.id]);
  expect(await turn()).toMatchObject({ state: "failed", reason: "The runner stopped answering." });
  expect((await work())?.endedAt).toBe(clock.at);
});

test("a turn that moved to another runner has no result", async () => {
  const { fixture, turn, started, run } = await setup();
  const { command, result } = await started();
  const { runnerId, generation } = command;
  const { token } = await fixture.work.issueGrant({
    ...{ runnerId, runId: run.id, generation, commandId: command.id },
  });
  const { candidateSha: _, ...rest } = result;
  await fixture.results.submit({
    ...{ runnerId, runId: run.id, generation, token },
    result: { ...rest, handedOver: true },
  });
  expect(await turn()).toMatchObject({
    ...{ state: "failed", result: null, reason: "The work moved to another runner." },
  });
});

test("a run that ends or gets lost ends its turn, and the runner saves its work first", async () => {
  for (const status of ["ended", "lost"] as const) {
    const { turn, work, sent, saved, started, report, db, run, now } = await setup();
    const { command } = await started();
    await db.transaction((q) => markRunSteps(q, run.id, status, now()));
    expect(await turn()).toMatchObject({ state: "stopping", reason: `Its run is ${status}.` });
    await report(command, { type: "checkpoint", reason: "stop", sha });
    expect(await turn()).toMatchObject({ state: "cancelled", reason: `Its run is ${status}.` });
    expect(await saved()).toBe(sha);
    expect(await sent()).toEqual(["run", "checkpoint", "cancel"]);
    expect((await work())?.endedAt).not.toBeNull();
  }
});

test("a run that ends without a runner ends its turn at once", async () => {
  const { fixture, turn, work, db, item, now } = await setup();
  await fixture.admit(1);
  await db.transaction((q) => loseActiveItemRunsSteps(q, item.id, now()));
  expect(await turn()).toMatchObject({ state: "cancelled", reason: "Its run is lost." });
  expect((await work())?.endedAt).not.toBeNull();
});

test("while a turn is open it says who works on the item, whatever run the item links to", async () => {
  const { fixture, turn, started, report, saved, db, item, now, clock } = await setup();
  const { command, submit } = await started();
  await placeAllWork(db, "running", { currentRunId: null });
  await report(command, { type: "checkpoint", reason: "interval", sha });
  expect(await saved()).toBe(sha);
  await db.run((q) => q.exec(q.orm.delete(q.t.job)));
  clock.at += 600_000;
  expect(await db.transaction((q) => driveItemSteps(q, item.id, now()))).toBeNull();
  clock.at -= 600_000;
  await submit();
  expect(await turn()).toMatchObject({ state: "done" });
  await expect(report(command, { type: "progress", text: "late" })).rejects.toThrow();
  await expect(fixture.results.read(command.runId, 1, command.id)).rejects.toThrow();
});
