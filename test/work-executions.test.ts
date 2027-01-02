import { afterEach, describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import {
  closeExpiredRunnerLeases,
  dropWorkResultsSteps,
  executionJobKey,
  getItemCandidate,
  halt,
  haltSteps,
  heartbeatInstance,
  listAgentBindings,
  recordItemCandidate,
  registerInstance,
  syncSteps,
  getWorkItemSteps,
  WorkAskChanged,
  type Db,
  type Job,
  type Q,
  type JobContext,
} from "../src/db";
import { BASE, scan, NEXT_HEAD, workExecutionFixture, HEAD } from "./work-execution-fixture";
import { RUNNER_LEASE_GRACE_MS, RUNNER_LEASE_MS } from "../src/runner-protocol";
import type { RunnerCommand } from "../src/runner-protocol";
import { publishBundleHandler } from "../src/runner-backend";
import { workspaceId } from "../src/workspace";
import { seed } from "./pglite-fixtures";

type Fixture = Awaited<ReturnType<typeof workExecutionFixture>>;
const MINUTE = 60_000;
const open: Fixture[] = [];

afterEach(async () => {
  for (const f of open.splice(0)) await f.close();
});

async function fixture(connections?: number) {
  const f = await workExecutionFixture(connections);
  open.push(f);
  return f;
}

async function sent(f: Fixture, position: number | string = 0) {
  const id = await f.ask(position);
  expect(await f.main.pass()).toBe(id);
  const command = await f.command(id);
  const { token } = await f.take(command);
  return { id, command, token };
}

const cancels = async (f: Fixture) =>
  (await f.commands()).filter((command) => command.type === "cancel");

const alive = async (f: Fixture) =>
  (
    await registerInstance(f.db, {
      ...{ role: "worker", host: "h", version: null, now: f.clock.now() },
    })
  ).id;

const jobOf = (db: Db, id: string) =>
  db.run((q) =>
    q.one(
      q.orm
        .select()
        .from(q.t.job)
        .where(eq(q.t.job.jobKey, executionJobKey(id))),
    ),
  );

describe("who may work for an item", () => {
  type Scene = { f: Fixture; runId: string; command: RunnerCommand };
  type Rows = (q: Parameters<Parameters<typeof seed>[1]>[0], scene: Scene) => PromiseLike<unknown>;
  const row = (change: Rows) => (scene: Scene) => seed(scene.f.db, (q) => change(q, scene));
  const item = (set: Record<string, unknown>) =>
    row((q, { f }) => q.orm.update(q.t.workItem).set(set).where(eq(q.t.workItem.id, f.item.id)));
  const runRow = (set: Record<string, unknown>) =>
    row((q, { runId }) => q.orm.update(q.t.run).set(set).where(eq(q.t.run.id, runId)));
  const work = (set: Record<string, unknown>) =>
    row((q, { runId }) =>
      q.orm.update(q.t.runnerWork).set(set).where(eq(q.t.runnerWork.runId, runId)),
    );
  const cases: Record<string, (scene: Scene) => Promise<unknown>> = {
    "nothing changed": async () => undefined,
    "a person asked to cancel": item({ cancelRequested: 1 }),
    "the item is cancelled": item({ state: "cancelled" }),
    "the item is paused": item({ state: "paused" }),
    "the item is merged": item({ state: "merged" }),
    "the item runs": item({ state: "running" }),
    "the item waits for an answer that nobody asked for": item({ state: "awaiting_input" }),
    "the run ended": runRow({ status: "ended" }),
    "the run was lost": runRow({ status: "lost" }),
    "the runner was revoked": row((q, { f }) =>
      q.orm.update(q.t.runner).set({ revokedAt: 1 }).where(eq(q.t.runner.id, f.runnerId)),
    ),
    "the runner got a new fence": row((q, { f }) =>
      q.orm.update(q.t.runner).set({ fence: 9 }).where(eq(q.t.runner.id, f.runnerId)),
    ),
    "the work ended": work({ endedAt: 1 }),
    "the work has a newer generation": work({ generation: 2 }),
    "the lease is long gone": async ({ f }) =>
      f.clock.advance(RUNNER_LEASE_MS + RUNNER_LEASE_GRACE_MS + 1),
    "the workspace lost the repository": row((q) => q.orm.delete(q.t.workspaceRepository)),
    "the item moved to another repository": row((q) =>
      q.orm.update(q.t.workItemRepository).set({ repo: "other" }),
    ),
  };
  const authority = async (change: (scene: Scene) => Promise<unknown>, execution: boolean) => {
    const f = await fixture();
    let command: RunnerCommand & { runId: string };
    if (execution) {
      const id = await f.ask(0);
      await f.main.pass();
      command = await f.command(id);
    } else {
      command = {
        ...scan,
        ...{ id: "01KD0000000000000000000000", runnerId: f.runnerId, workspaceId: f.workspaceId },
        ...{ issuedAt: f.clock.now(), expiresAt: f.clock.now() + 60 * MINUTE },
        ...{ runId: f.run.id, itemId: f.item.id, generation: 1 },
        repository: { ...scan.repository, id: f.repository },
      } as Extract<RunnerCommand, { type: "checks" }>;
      await f.main.work.assign(command as Extract<RunnerCommand, { type: "checks" }>);
    }
    await change({ f, runId: command.runId, command });
    return await f.main.work
      .issueGrant({
        ...{ runnerId: f.runnerId, runId: command.runId, commandId: command.id, generation: 1 },
      })
      .then(
        () => "allowed",
        (error: Error) => error.message,
      );
  };

  test.each(Object.keys(cases))("both rules agree when %s", async (name) => {
    const before = await authority(cases[name]!, false);
    expect(await authority(cases[name]!, true)).toBe(before);
    expect(before === "allowed").toBe(["nothing changed", "the item runs"].includes(name));
  });

  test("only the current run may differ: an execution stands on its commit instead", async () => {
    const other = item({ currentRunId: null });
    expect(await authority(other, false)).toBe("Run is no longer active.");
    expect(await authority(other, true)).toBe("allowed");
    const candidate = row((q) => q.orm.update(q.t.itemCandidate).set({ sha: NEXT_HEAD }));
    expect(await authority(candidate, false)).toBe("allowed");
    expect(await authority(candidate, true)).toBe("Run is no longer active.");
    const stopped = row((q) => q.orm.update(q.t.execution).set({ state: "cancelled", endedAt: 1 }));
    expect(await authority(stopped, true)).toBe("Run is no longer active.");
  });
});

describe("a command of an execution", () => {
  test("is sent with its row and marked away at once, and its answer ends everything", async () => {
    const f = await fixture();
    const { id, command, token } = await sent(f);
    expect(command).toMatchObject({
      itemId: f.item.id,
      generation: 1,
      repository: { baseSha: HEAD },
    });
    expect(await f.read(id)).toMatchObject({ state: "away", dispatchId: command.id });
    expect(await f.workOf(id)).toMatchObject({ commandId: command.id, endedAt: null });
    expect((await f.current()).currentRunId).toBe(f.run.id);
    expect(await f.occupied()).toEqual({ capacity: 1, occupied: 1 });
    await f.submit(command, token);
    const at = { runId: command.runId, generation: 1, commandId: command.id };
    expect(await f.read(id)).toMatchObject({ state: "done", reason: null, result: at });
    expect((await f.workOf(id))?.endedAt).toBe(f.clock.now());
    expect(await f.occupied()).toEqual({ capacity: 1, occupied: 0 });
    expect(await f.ask(0)).toBe(id);
    expect(await f.main.results.saved(at)).toMatchObject({ runnerId: f.runnerId });
  });

  test("that fails before it is saved sends nothing and is asked again", async () => {
    const f = await fixture();
    const id = await f.ask(0);
    await seed(f.db, (q) =>
      q.orm.update(q.t.runner).set({ status: "draining" }).where(eq(q.t.runner.id, f.runnerId)),
    );
    await f.main.pass();
    expect(await f.read(id)).toMatchObject({ dispatchId: null, state: "waiting", errors: 1 });
    expect(await f.workOf(id)).toBeUndefined();
    expect(await f.commands()).toEqual([]);
    const runs = await f.db.run((q) => q.all(q.orm.select().from(q.t.run)));
    expect(runs).toHaveLength(1);
    await seed(f.db, (q) =>
      q.orm.update(q.t.runner).set({ status: "active" }).where(eq(q.t.runner.id, f.runnerId)),
    );
    f.clock.advance(10_000);
    await f.main.pass();
    expect(await f.read(id)).toMatchObject({ state: "away" });
  });

  test("outlives the control plane that sent it", async () => {
    const f = await fixture();
    const { id, command, token } = await sent(f);
    const second = f.plane("two");
    await second.results.submit({
      ...{ runnerId: f.runnerId, runId: command.runId, generation: 1, token },
      result: {
        ...{ executionId: workspaceId(), commandId: command.id, role: "implementer" },
        stopReason: "end_turn",
        ...{ timedOut: false, cancelled: false, authRequired: false, agentExited: true },
      },
    });
    expect(await f.read(id)).toMatchObject({ state: "done" });
    expect(await second.pass()).toBeNull();
  });

  test("is sent once when two control planes work on the same item", async () => {
    const f = await fixture(4);
    const second = f.plane("two");
    const ids = await Promise.all([f.ask(0), f.ask(0), f.ask(1)]);
    expect(new Set(ids).size).toBe(2);
    for (let turn = 0; turn < 4; turn++) await Promise.all([f.main.pass(), second.pass()]);
    const states = await Promise.all([ids[0], ids[2]].map(async (id) => (await f.read(id!)).state));
    expect(states.sort()).toEqual(["away", "waiting"]);
    expect(await f.occupied()).toEqual({ capacity: 1, occupied: 1 });
    const work = await f.db.run((q) => q.all(q.orm.select().from(q.t.runnerWork)));
    expect(work).toHaveLength(1);
  });

  test("waits for the one before it and comes as soon as that one ends", async () => {
    const f = await fixture();
    const first = await sent(f, 0);
    const next = await f.ask(1);
    expect(await f.main.pass()).toBe(next);
    expect(await f.read(next)).toMatchObject({
      state: "waiting",
      errors: 0,
      reason: "Another command of this work runs.",
    });
    expect(await f.main.pass()).toBeNull();
    await f.submit(first.command, first.token);
    expect(await f.main.pass()).toBe(next);
    expect(await f.read(next)).toMatchObject({ state: "away" });
    expect(await f.occupied()).toEqual({ capacity: 1, occupied: 1 });
  });

  test("waits while the one before it still saves its work after a stop", async () => {
    const f = await fixture();
    const { id } = await sent(f, 0);
    await seed(f.db, (q) =>
      q.orm
        .update(q.t.execution)
        .set({ state: "stopping", reason: "Stopped." })
        .where(eq(q.t.execution.id, id)),
    );
    const next = await f.ask(1);
    expect(await f.main.pass()).toBe(next);
    expect(await f.read(next)).toMatchObject({
      state: "waiting",
      reason: "Another command of this work runs.",
    });
  });

  test("counts one answer, and none that names an older command", async () => {
    const f = await fixture();
    const first = await sent(f);
    await expect(f.submit({ ...first.command, id: "other" }, first.token)).rejects.toThrow();
    expect(await f.read(first.id)).toMatchObject({ state: "away" });
    await f.submit(first.command, first.token, { errorMessage: "The runner broke." });
    expect(await f.read(first.id)).toMatchObject({ state: "failed", reason: "The runner broke." });
    await expect(f.submit(first.command, first.token)).rejects.toThrow();
    const again = await f.ask(0);
    expect(again).not.toBe(first.id);
    await f.main.pass();
    await expect(f.submit(first.command, first.token)).rejects.toThrow();
    expect(await f.read(first.id)).toMatchObject({ state: "failed" });
    expect(await f.read(again)).toMatchObject({ state: "away", number: 2 });
  });

  test("ends as failed when it was cut short", async () => {
    const f = await fixture();
    const reasons = {
      "The command ran longer than allowed.": { timedOut: true },
      "The runner stopped the command.": { cancelled: true },
      "The runner did not finish the command.": { stopReason: "max_tokens" as const },
      "The agent has to sign in again.": { authRequired: true },
    };
    for (const [reason, more] of Object.entries(reasons)) {
      const { id, command, token } = await sent(f);
      await f.submit(command, token, more);
      expect(await f.read(id)).toMatchObject({ state: "failed", reason });
    }
  });

  test("writes one line of usage, which ends with it", async () => {
    const f = await fixture();
    const { command, token } = await sent(f);
    f.clock.advance(5_000);
    await f.submit(command, token);
    const usage = await f.db.run((q) =>
      q.all(
        q.orm
          .select()
          .from(q.t.runnerExecutionUsage)
          .where(eq(q.t.runnerExecutionUsage.itemId, f.item.id)),
      ),
    );
    expect(usage).toMatchObject([
      { commandId: command.id, runId: command.runId, outcome: "success", endedAt: f.clock.now() },
    ]);
  });
});

describe("the runner that a command goes to", () => {
  test("a check without a machine of its own is refused, and nothing is sent", async () => {
    const f = await fixture();
    const other = await f.addRunner("other");
    const id = await f.ask(0, { input: { command: scan, runnerId: other } });
    expect(await f.main.pass()).toBe(id);
    expect(await f.read(id)).toMatchObject({
      ...{ state: "failed", reason: "Check plugins require this work's awake VM." },
      reasonCode: "no_issue_vm",
    });
    expect([await f.commands(), await f.commands(other)]).toEqual([[], []]);
  });

  test("the checks of a repository go to the next runner when the first one is full", async () => {
    const places: string[] = [];
    const f = await workExecutionFixture(1, { place: async () => places });
    open.push(f);
    const spare = await f.addRunner("spare");
    const { item } = await f.addItem("neighbour", f.runnerId);
    places.push(f.runnerId, spare);
    const before = await f.ask(0, {}, item.id);
    expect(await f.main.pass()).toBe(before);
    const id = await f.ask(0, { input: { command: scan, room: { need: null } } });
    expect(await f.main.pass()).toBe(id);
    expect((await f.read(id)).state).toBe("away");
    expect((await f.command(id)).runnerId).toBe(spare);
    expect((await f.read(before)).state).toBe("away");
  });
});

describe("time", () => {
  test("a command without an answer ends at its limit, with a cancel", async () => {
    const f = await fixture();
    const { id, command } = await sent(f);
    const one = await alive(f);
    for (let minute = 0; minute < 30; minute++) {
      f.clock.advance(MINUTE);
      await heartbeatInstance(f.db, one, f.clock.now());
      await f.main.work.heartbeat(f.runnerId, {}, undefined, undefined, [
        { runId: command.runId, generation: 1 },
      ]);
    }
    expect(await f.main.pass()).toBe(id);
    expect(await f.read(id)).toMatchObject({ state: "failed" });
    expect(await cancels(f)).toMatchObject([{ runId: command.runId }]);
  });

  test("the time in which no control plane lived is given back", async () => {
    const f = await fixture();
    await alive(f);
    const { id, command, token } = await sent(f);
    f.clock.advance(10 * MINUTE);
    const two = await alive(f);
    f.clock.advance(20 * MINUTE);
    await heartbeatInstance(f.db, two, f.clock.now());
    expect(await f.main.pass()).toBe(id);
    expect(await f.read(id)).toMatchObject({ state: "away" });
    expect((await jobOf(f.db, id))!.runAt).toBe(f.clock.now() + 10 * MINUTE);
    await f.db.run((q) =>
      q.exec(q.orm.update(q.t.runnerWork).set({ leaseUntil: f.clock.now() + MINUTE })),
    );
    await f.db.run((q) =>
      q.exec(q.orm.update(q.t.runnerWorkGrant).set({ expiresAt: f.clock.now() + MINUTE })),
    );
    await f.submit(command, token);
    expect(await f.read(id)).toMatchObject({ state: "done" });
  });

  test("no time is given back past the life of the command", async () => {
    const f = await fixture();
    await alive(f);
    const { id, command } = await sent(f);
    f.clock.advance(MINUTE);
    const gone = command.expiresAt - f.clock.now() - MINUTE;
    f.clock.advance(gone);
    await alive(f);
    expect(await f.main.pass()).toBe(id);
    expect(await f.read(id)).toMatchObject({ state: "away" });
    expect((await jobOf(f.db, id))!.runAt).toBe(command.expiresAt);
    f.clock.advance(MINUTE);
    expect(await f.main.pass()).toBe(id);
    expect(await f.read(id)).toMatchObject({ state: "failed" });
  });

  test("a runner that went away ends its execution, also when its lease ran out unseen", async () => {
    const f = await fixture();
    const { id, command } = await sent(f);
    f.clock.advance(RUNNER_LEASE_MS + RUNNER_LEASE_GRACE_MS + 1);
    expect(await closeExpiredRunnerLeases(f.db, f.clock.now())).toEqual([command.runId]);
    expect(await f.read(id)).toMatchObject({
      state: "failed",
      reason: "The runner stopped answering.",
    });
    expect((await f.current()).state).toBe("verifying");
    expect(await f.cancelPending()).toBe(true);
    expect(await closeExpiredRunnerLeases(f.db, f.clock.now())).toEqual([]);
  });

  test("a runner that no longer has the command ends its execution", async () => {
    const f = await fixture();
    const { id, command } = await sent(f);
    f.clock.advance(MINUTE);
    const answer = await f.main.work.heartbeat(f.runnerId, {}, undefined, undefined, []);
    expect(answer.fenced).toEqual([{ runId: command.runId, generation: 1 }]);
    expect(await f.read(id)).toMatchObject({
      state: "failed",
      reason: "The runner no longer has the command.",
    });
  });
});

describe("Stop", () => {
  test("cancels the command, and the slot is free only when the runner confirms", async () => {
    const f = await fixture();
    const { id, command, token } = await sent(f);
    const waiting = await f.ask(1);
    expect(await halt(f.db, await f.current(), f.clock.now())).toBeTruthy();
    expect(await f.read(id)).toMatchObject({ state: "cancelled" });
    expect(await f.read(waiting)).toMatchObject({ state: "cancelled" });
    expect(await jobOf(f.db, waiting)).not.toMatchObject({ status: "pending" });
    expect(await cancels(f)).toMatchObject([{ runId: command.runId, generation: 1 }]);
    const grants = await f.db.run((q) => q.all(q.orm.select().from(q.t.runnerWorkGrant)));
    expect(grants).toEqual([]);
    expect(await f.occupied()).toEqual({ capacity: 1, occupied: 1 });
    await expect(f.submit(command, token)).rejects.toThrow();
    expect(await f.read(id)).toMatchObject({ state: "cancelled", result: null });
    await f.confirmStopped(command);
    expect(await f.occupied()).toEqual({ capacity: 1, occupied: 0 });
    expect(await f.main.pass()).toBeNull();
  });

  test("a new commit ends what runs for the old one, and its late answer changes nothing", async () => {
    const f = await fixture();
    const { id, command, token } = await sent(f);
    await recordItemCandidate(f.db, {
      ...(await getItemCandidate(f.db, f.item.id))!,
      sha: NEXT_HEAD,
      recordedAt: f.clock.now(),
    });
    expect(await f.read(id)).toMatchObject({
      state: "cancelled",
      reason: "The work has a newer commit.",
    });
    await expect(f.submit(command, token)).rejects.toThrow();
    const next = await f.ask("next", { head: NEXT_HEAD });
    await f.main.pass();
    expect(await f.read(next)).toMatchObject({
      state: "waiting",
      reason: "The runner still stops the last command.",
    });
    await f.confirmStopped(command);
    f.clock.advance(10_000);
    await f.main.pass();
    expect(await f.read(next)).toMatchObject({ state: "away" });
    const stale = await f.ask("stale");
    await f.submit(await f.command(next), (await f.take(await f.command(next))).token);
    await f.main.pass();
    expect(await f.read(stale)).toMatchObject({
      state: "failed",
      reason: "The work was stopped or has another commit now.",
    });
  });
});

describe("the same question", () => {
  test("has to ask the same, and a rejected answer is asked again", async () => {
    const f = await fixture();
    const { id, command, token } = await sent(f);
    const tool = { ...scan.tool, args: ["--other"] };
    const changed = () => f.ask(0, { input: { command: { ...scan, tool } } });
    await expect(changed()).rejects.toThrow(WorkAskChanged);
    await f.submit(command, token);
    await expect(changed()).rejects.toThrow(
      "The check asked for another command than before at 0.",
    );
    const drop = (prefix: string) =>
      f.db.transaction((q) => dropWorkResultsSteps(q, f.item.id, prefix, "No use.", f.clock.now()));
    await drop("check:item:other:");
    expect(await f.ask(0)).toBe(id);
    await drop("check:item:security:h:");
    const again = await changed();
    expect(await f.read(again)).toMatchObject({ number: 2, state: "waiting" });
    expect(await f.workRow(again)).toMatchObject({ itemId: f.item.id, head: HEAD });
  });
});

/* Why: The runner handed its commit over and is gone, so the job that publishes it also ends the work. */
async function lostPublication(f: Fixture, command: Awaited<ReturnType<typeof sent>>["command"]) {
  const { runId, id: commandId } = command;
  const id = workspaceId();
  await seed(
    f.db,
    (q) =>
      q.orm.insert(q.t.runBundle).values({
        ...{ id, workspaceId: f.workspaceId, itemId: f.item.id, runId, commandId, generation: 1 },
        ...{ repository: f.repository, kind: "candidate", sequence: 0, status: "ready" },
        ...{ candidateSha: NEXT_HEAD, outcome: { commandId }, reservedAt: 0, createdAt: 0 },
        readyAt: 0,
      }),
    (q) =>
      q.orm
        .update(q.t.runnerWork)
        .set({ lostAt: f.clock.now() })
        .where(eq(q.t.runnerWork.runId, runId)),
  );
  const publish = publishBundleHandler(
    f.db,
    () => Promise.reject(new Error("Nothing may be pushed.")),
    (q, run, workspace) => f.main.work.scopeSteps(q, run, workspace),
    () => f.clock.now(),
  );
  const job = { payload: { receiptId: id }, attempts: 1 } as unknown as Job;
  return () =>
    publish(job, {
      signal: new AbortController().signal,
      isCurrentSteps: () => syncSteps(() => true),
    } as Partial<JobContext> as JobContext);
}

const deadlocks = (settled: PromiseSettledResult<unknown>[]) =>
  settled.filter(
    (one) => one.status === "rejected" && Bun.inspect(one.reason).includes("deadlock detected"),
  );

async function turnStarter() {
  const f = await fixture(4);
  await f.addAgent("codex");
  await seed(f.db, (q) => q.orm.update(q.t.workItem).set({ state: "running" }));
  const [binding] = await listAgentBindings(f.db, f.workspaceId);
  const at = { runnerId: f.runnerId, runId: f.run.id, workspaceId: f.workspaceId };
  const start = (generation: number) =>
    f.main.work.assign({
      ...{ ...at, type: "run", id: workspaceId(), generation, itemId: f.item.id },
      ...{ issuedAt: f.clock.now(), expiresAt: f.clock.now() + 300_000, prompt: "Work on it." },
      repository: { id: f.repository, baseSha: BASE },
      profile: { agent: "codex", model: "model" },
      account: { accountId: binding!.accountId, bindingId: binding!.id },
    });
  await start(1);
  return { ...f, at, start };
}
const pause = (q: Q) =>
  q.exec(q.orm.select({ wait: sql`pg_sleep(0.2)` }).from(sql`(SELECT 1) AS one`));

test("a stop while the agent's next turn starts on the same runner blocks nobody", async () => {
  const { at, start, ...f } = await turnStarter();
  await f.main.work.finish(at.runId, 1);
  const locked = Promise.withResolvers<void>();
  const stop = f.db.transaction(function* (q) {
    yield* getWorkItemSteps(q, f.item.id, true);
    yield* syncSteps(() => locked.resolve());
    yield* pause(q);
    yield* f.main.work.enqueueSteps(q, {
      ...{ ...at, type: "cancel", id: workspaceId(), generation: 1 },
      ...{ issuedAt: f.clock.now(), expiresAt: f.clock.now() + 60_000 },
    });
  });
  await locked.promise;
  const settled = await Promise.allSettled([stop, start(2)]);
  expect(deadlocks(settled)).toEqual([]);
  expect(settled[0]).toMatchObject({ status: "fulfilled" });
});

/* Why: PGlite has one connection, so only a real server can show a deadlock. */
test("Stop, an expired lease, a publication, an answer and a heartbeat at once end it once", async () => {
  const f = await fixture(8);
  for (let round = 0; round < (process.env.PAWS_TEST_DATABASE_URL ? 25 : 2); round++) {
    await seed(f.db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ state: "verifying", cancelRequested: 0, currentRunId: f.run.id })
        .where(eq(q.t.workItem.id, f.item.id)),
    );
    const { id, command, token } = await sent(f, `round-${round}`);
    await f.ask(`round-${round}-next`);
    f.clock.advance(RUNNER_LEASE_MS + RUNNER_LEASE_GRACE_MS + 1);
    const { runId } = command;
    const publish = await lostPublication(f, command);
    const settled = await Promise.allSettled([
      f.db.transaction(function* (q) {
        const item = (yield* getWorkItemSteps(q, f.item.id, true))!;
        yield* haltSteps(q, item, f.clock.now());
      }),
      closeExpiredRunnerLeases(f.db, f.clock.now()),
      f.submit(command, token),
      f.main.work.heartbeat(f.runnerId, {}, undefined, undefined, [{ runId, generation: 1 }]),
      recordItemCandidate(f.db, {
        ...(await getItemCandidate(f.db, f.item.id))!,
        recordedAt: f.clock.now(),
      }),
      f.main.pass(),
      publish(),
    ]);
    expect(settled.at(-1)).toMatchObject({ status: "fulfilled" });
    expect(deadlocks(settled)).toEqual([]);
    expect((await f.read(id)).endedAt).not.toBeNull();
    expect((await f.workOf(id))?.endedAt).not.toBeNull();
    await f.confirmStopped(command);
    expect(await f.occupied()).toEqual({ capacity: 1, occupied: 0 });
    const ends = await f.db.run((q) =>
      q.all(
        q.orm
          .select({ id: q.t.job.id })
          .from(q.t.job)
          .where(inArray(q.t.job.jobKey, [`ended:${id}`])),
      ),
    );
    expect(ends).toHaveLength(1);
  }
}, 60_000);
