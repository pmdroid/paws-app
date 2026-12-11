import { afterEach, describe, expect, test } from "bun:test";
import { FakeClock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  enqueueJob,
  enqueueOutbox,
  saveProviderUsageSteps,
  type Db,
} from "../src/db";
import { createMetricsRecorder, recordQueueDepths, type MetricsRecorder } from "../src/metrics";
import { tempStore } from "./pglite";
import { seed, withoutForeignKeys } from "./pglite-fixtures";

const START = Date.UTC(2026, 10, 25, 10, 0, 0);
let closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(closers.map((close) => close()));
  closers = [];
});

async function store(): Promise<Db> {
  const opened = await tempStore();
  closers.push(opened.close);
  return opened.db;
}

function observed(clock: FakeClock): MetricsRecorder {
  return createMetricsRecorder({ now: () => clock.now() });
}

function labelsOf(recorder: MetricsRecorder, name: string) {
  return recorder
    .drain(Number.POSITIVE_INFINITY)
    .filter((row) => row.name === name)
    .map((row) => row.labels);
}

describe("queue metrics", () => {
  test("a job enqueued at t=0 and claimed at t=3 s records a 3 s job.wait for its queue", async () => {
    const db = await store();
    const clock = new FakeClock(START);
    const recorder = observed(clock);
    const loop = new JobLoop(db, clock, { observe: recorder.recordDuration.bind(recorder) });
    loop.register("report", () => clock.advance(250));
    await enqueueJob(db, { queue: "report", now: START, runAt: START });
    clock.advance(3_000);
    await loop.tick();
    const rows = recorder.drain(Number.POSITIVE_INFINITY);
    const wait = rows.find((row) => row.name === "job.wait");
    expect(wait?.labels).toEqual({ queue: "report" });
    expect(wait?.sum).toBe(3_000);
    const run = rows.find((row) => row.name === "job.run");
    expect(run?.labels).toEqual({ queue: "report", outcome: "done" });
    expect(run?.sum).toBe(250);
  });

  test("a throwing handler records a failed job.run", async () => {
    const db = await store();
    const clock = new FakeClock(START);
    const recorder = observed(clock);
    const loop = new JobLoop(db, clock, { observe: recorder.recordDuration.bind(recorder) });
    loop.register("report", () => {
      throw new Error("boom");
    });
    await enqueueJob(db, { queue: "report", now: START, runAt: START });
    await loop.tick();
    expect(labelsOf(recorder, "job.run")).toEqual([{ queue: "report", outcome: "failed" }]);
  });

  test("outbox delivery records its wait and delivery time by kind and outcome", async () => {
    const db = await store();
    const clock = new FakeClock(START);
    const recorder = observed(clock);
    const outbox = new OutboxDispatcher(db, clock, {
      observe: recorder.recordDuration.bind(recorder),
    });
    outbox.setHandler(() => clock.advance(40));
    await enqueueOutbox(db, {
      target: "linear",
      op: "activity",
      idempotencyKey: "one",
      delivery: "critical",
      now: START,
    });
    clock.advance(1_500);
    await outbox.tick();
    await outbox.idle();
    const rows = recorder.drain(Number.POSITIVE_INFINITY);
    const wait = rows.find((row) => row.name === "outbox.wait");
    expect(wait?.labels).toEqual({ kind: "critical" });
    expect(wait?.sum).toBe(1_500);
    const deliver = rows.find((row) => row.name === "outbox.deliver");
    expect(deliver?.labels).toEqual({ kind: "critical", outcome: "delivered" });
    expect(deliver?.sum).toBe(40);
  });

  test("queue gauges record depth and oldest age even when the runner read throws", async () => {
    const db = await store();
    await enqueueJob(db, { queue: "report", now: START, runAt: START - 10_000 });
    await enqueueJob(db, { queue: "report", now: START, runAt: START - 4_000 });
    await enqueueJob(db, { queue: "sweep", now: START, runAt: START - 1_000 });
    await enqueueJob(db, { queue: "later", now: START, runAt: START + 60_000 });
    await enqueueOutbox(db, {
      target: "linear",
      op: "activity",
      idempotencyKey: "a",
      delivery: "progress",
      now: START - 7_000,
    });
    const recorder = createMetricsRecorder({ now: () => START });
    let runnerReads = 0;
    const failingStore: Db = {
      ...db,
      run: async (body) => {
        if (body.name === "sampleRunners") {
          runnerReads++;
          throw new Error("runner read failed");
        }
        return db.run(body);
      },
    };
    await recordQueueDepths(failingStore, { recorder, now: START });
    expect(runnerReads).toBe(1);
    const rows = recorder.drain(Number.POSITIVE_INFINITY);
    const gauges = (name: string) =>
      Object.fromEntries(
        rows
          .filter((row) => row.name === name)
          .map((row) => [Object.values(row.labels)[0], row.gauge]),
      );
    expect(gauges("job.depth")).toEqual({ report: 2, sweep: 1 });
    expect(gauges("job.oldest_age_ms")).toEqual({ report: 10_000, sweep: 1_000 });
    expect(gauges("outbox.depth")).toEqual({ progress: 1 });
    expect(gauges("outbox.oldest_age_ms")).toEqual({ progress: 7_000 });
    expect(rows.find((row) => row.name === "intake.depth")?.gauge).toBe(0);
  });

  test("the queue job samples runner slots, liveness and enabled account windows", async () => {
    const db = await store();
    await withoutForeignKeys(db);
    const runner = { workspaceId: "ws", createdAt: START, ownerUserId: "user", status: "active" };
    const account = { workspaceId: "ws", createdAt: START, id: "acct", agent: "claude" };
    const disabled = { ...account, id: "disabled" };
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.runner).values([
          { ...runner, id: "r1", name: "Astra", lastSeenAt: START - 30_000 },
          { ...runner, id: "r2", name: "Boreas", lastSeenAt: START - 300_000 },
        ]),
      (q) => q.orm.insert(q.t.runnerCapacity).values({ runnerId: "r1", capacity: 4 }),
      (q) =>
        q.orm.insert(q.t.runnerWork).values(
          ["w1", "w2"].map((id) => ({
            runId: id,
            commandId: id,
            runnerId: "r1",
            workspaceId: "ws",
            generation: 1,
            runnerFence: 0,
            leaseUntil: START + 60_000,
          })),
        ),
      (q) =>
        q.orm.insert(q.t.agentAccount).values([
          { ...account, label: "private@example.test", updatedAt: START },
          { ...disabled, label: "Disabled", updatedAt: START, enabled: 0 },
        ]),
    );
    const limits = [
      { window: "5-hour", usedPercent: 40, resetsAt: null },
      { window: "weekly", usedPercent: 90, resetsAt: null },
    ];
    for (const enabledOrDisabled of [account, disabled])
      await db.transaction((q) => saveProviderUsageSteps(q, enabledOrDisabled, limits, START));

    const recorder = createMetricsRecorder({ now: () => START });
    await recordQueueDepths(db, { recorder, now: START });
    const samples = recorder.drain(Infinity);
    const gauges = (name: string) =>
      samples.filter((row) => row.name === name).map(({ labels, gauge }) => ({ labels, gauge }));
    expect(
      Object.fromEntries(
        gauges("runner.online").map(({ labels, gauge }) => [labels.runner, gauge]),
      ),
    ).toEqual({ Astra: 1, Boreas: 0 });
    expect(gauges("runner.slots.capacity")).toEqual([{ labels: { runner: "Astra" }, gauge: 4 }]);
    expect(gauges("runner.slots.occupied")).toEqual([{ labels: { runner: "Astra" }, gauge: 2 }]);
    expect(gauges("agent.account.used_percent")).toEqual(
      limits.map(({ window, usedPercent }) => ({
        labels: { agent: "claude", account: "acct", window },
        gauge: usedPercent,
      })),
    );
  });
  test("revoked runners leave the slot gauges, paused ones stay, and one live row per name exports", async () => {
    const db = await store();
    await withoutForeignKeys(db);
    const base = { workspaceId: "ws", createdAt: START, ownerUserId: "user", status: "active" };
    const revoked = { ...base, status: "revoked", revokedAt: START - 60_000 };
    const seen = START - 30_000;
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.runner).values([
          { ...revoked, id: "gone", name: "Retired", lastSeenAt: seen },
          { ...revoked, id: "old1", name: "Shared", lastSeenAt: seen },
          { ...revoked, id: "old2", name: "Shared", lastSeenAt: seen + 1 },
          { ...revoked, id: "old3", name: "Shared", lastSeenAt: null },
          { ...base, id: "live", name: "Shared", lastSeenAt: START - 400_000 },
          { ...base, id: "paused", name: "Resting", status: "paused", lastSeenAt: seen },
          { ...revoked, id: "vm", name: "paws-iv-1", isolation: "issue_vm", lastSeenAt: null },
          { ...base, id: "twinOld", name: "Twin", lastSeenAt: START - 400_000 },
          { ...base, id: "twinNew", name: "Twin", lastSeenAt: seen },
        ]),
      (q) =>
        q.orm.insert(q.t.runnerCapacity).values(
          [
            ["gone", 3],
            ["old1", 7],
            ["old2", 7],
            ["old3", 7],
            ["live", 2],
            ["paused", 3],
            ["vm", 1],
            ["twinOld", 5],
            ["twinNew", 6],
          ].map(([runnerId, capacity]) => ({
            runnerId: String(runnerId),
            capacity: Number(capacity),
          })),
        ),
    );
    const recorder = createMetricsRecorder({ now: () => START });
    await recordQueueDepths(db, { recorder, now: START });
    const samples = recorder.drain(Infinity);
    const series = (name: string) =>
      samples.filter((row) => row.name === name).map(({ labels, gauge }) => [labels.runner, gauge]);
    expect(series("runner.online").sort()).toEqual([
      ["Resting", 1],
      ["Shared", 0],
      ["Twin", 1],
    ]);
    expect(series("runner.slots.capacity").sort()).toEqual([
      ["Resting", 3],
      ["Shared", 2],
      ["Twin", 6],
    ]);
    expect(series("runner.slots.occupied").sort()).toEqual([
      ["Resting", 0],
      ["Shared", 0],
      ["Twin", 0],
    ]);
  });
});
