import { afterEach, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { JOB_KIND, type Checkpoint, type StartupDecision } from "../src/core";
import {
  beginImplementRun,
  claimNextJob,
  closeExpiredRunnerLeases,
  finishRunnerWorkSteps,
  getRun,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  openPostgres,
  postgresDb,
  prepareShutdown,
  recoverOnStartup,
  registerInstance,
  type Db,
} from "../src/db";
import { holdItemJob } from "./held-job";
import { pgliteServer, sqlRows } from "./pglite";
import { factsOf, HOUR, progressJobs, seedFixture, violations } from "./workflow-world";

const NOW = 1_800_000_000_000;
const DEAD_AT = NOW - 10 * 60_000;
const LEASE = NOW + 60_000;
const checkpoint: Checkpoint = { phase: "running", wipCommit: "wip", turn: 1, baseSha: "base" };

let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.reverse()) await close();
  cleanup = [];
});

async function twoStores(): Promise<[Db, Db]> {
  const server = await pgliteServer();
  const pool = openPostgres(server.url);
  cleanup.push(server.close, () => pool.$client.close());
  return [server.store, postgresDb(pool)];
}

async function abandonedRun(db: Db, itemId: string): Promise<string> {
  await insertQueuedItem(db, { id: itemId, sessionKey: `${itemId}-session`, now: DEAD_AT });
  const { run } = await beginImplementRun(db, itemId, DEAD_AT, checkpoint);
  return run.id;
}

async function liveRunnerWork(db: Db, runId: string, generation = 1) {
  await db.transaction(function* (q) {
    yield* q.exec(q.orm.execute(sql`SET LOCAL session_replication_role = replica`));
    yield* q.exec(
      q.orm.insert(q.t.runnerCommand).values({
        id: `${runId}-command-${generation}`,
        runId,
        runnerId: "box",
        generation,
        kind: "run",
        envelope: {},
        expiresAt: LEASE + 60_000,
      }),
    );
    yield* q.exec(
      q.orm.insert(q.t.runnerWork).values({
        runId,
        runnerId: "box",
        workspaceId: "ws",
        generation,
        runnerFence: 0,
        commandId: `${runId}-command-${generation}`,
        leaseUntil: LEASE,
      }),
    );
    yield* q.exec(
      q.orm.insert(q.t.runnerWorkGrant).values({
        tokenHash: `${runId}-grant-${generation}`,
        runId,
        generation,
        expiresAt: LEASE,
      }),
    );
  });
}

function authority(db: Db) {
  return sqlRows(
    db,
    `SELECT w.run_id, w.generation::int, w.lease_until::text lease, w.ended_at,
       c.expires_at::text command, g.expires_at::text grant_expiry
     FROM runner_work w
     JOIN runner_command c ON c.id = w.command_id
     LEFT JOIN runner_work_grant g ON g.run_id = w.run_id AND g.generation = w.generation
     ORDER BY w.run_id`,
  );
}

async function resumes(db: Db, itemId: string) {
  return (await listJobs(db)).filter(
    (job) =>
      job.queue === JOB_KIND.resume && (job.payload as { itemId?: string }).itemId === itemId,
  );
}

function barrier(parties: number) {
  let waiting = 0;
  const all = Promise.withResolvers<void>();
  return () => {
    if (++waiting === parties) all.resolve();
    return all.promise;
  };
}

describe("recovery beside other control planes", () => {
  test("a web process leaves lost work, its attempts, jobs and leases alone", async () => {
    const [db] = await twoStores();
    const runId = await abandonedRun(db, "acme-1");
    await liveRunnerWork(db, runId);
    const before = await authority(db);

    expect(await recoverOnStartup(db, NOW, { role: "web" })).toEqual([]);

    expect(await getWorkItem(db, "acme-1")).toMatchObject({
      state: "running",
      recoveryAttempts: 0,
    });
    expect(await resumes(db, "acme-1")).toEqual([]);
    expect(await authority(db)).toEqual(before);
  });

  const runners: {
    runner: string;
    decision: StartupDecision;
    item: { state: string; recoveryAttempts: number };
  }[] = [
    {
      runner: "a live runner",
      decision: { type: "resume", freshSession: true, checkpoint, reattach: true },
      item: { state: "running", recoveryAttempts: 0 },
    },
    {
      runner: "no runner",
      decision: { type: "resume", freshSession: true, checkpoint },
      item: { state: "recovering", recoveryAttempts: 1 },
    },
  ];

  for (const scenario of runners)
    test(`two workers that start at once with ${scenario.runner} decide once`, async () => {
      const [first, second] = await twoStores();
      const runId = await abandonedRun(first, "acme-1");
      if (scenario.runner === "a live runner") await liveRunnerWork(first, runId);
      const bothObserved = barrier(2);
      const starts = async (db: Db, host: string) => {
        const { id } = await registerInstance(db, {
          role: "worker",
          host,
          version: null,
          now: NOW,
        });
        return { role: "worker", instanceId: id, beforeClaim: bothObserved } as const;
      };
      const [a, b] = [await starts(first, "acme-a"), await starts(second, "acme-b")];

      const decisions = await Promise.all([
        recoverOnStartup(first, NOW, a),
        recoverOnStartup(second, NOW, b),
      ]);

      expect(decisions.flat()).toEqual([scenario.decision]);
      expect(await getWorkItem(first, "acme-1")).toMatchObject(scenario.item);
      expect(await resumes(first, "acme-1")).toHaveLength(1);
      if (scenario.runner === "a live runner") {
        expect((await getRun(first, runId))?.status).toBe("active");
        expect(await authority(first)).toEqual([
          expect.objectContaining({ run_id: runId, generation: 1, ended_at: null }),
        ]);
      }
    });

  test("two workers claim the job of a dead one once, and only after its lease", async () => {
    const [first, second] = await twoStores();
    await abandonedRun(first, "acme-1");
    const until = NOW + 30_000;
    const id = await holdItemJob(first, "acme-1", { by: "acme-dead", now: DEAD_AT, until });
    const claims = (now: number) =>
      Promise.all([
        claimNextJob(first, { workerId: "acme-a", queues: [JOB_KIND.start], now }),
        claimNextJob(second, { workerId: "acme-b", queues: [JOB_KIND.start], now }),
      ]).then((jobs) => jobs.filter((job) => job !== null));
    expect(await claims(until - 1)).toEqual([]);
    expect(await claims(until)).toMatchObject([{ id, attempts: 2 }]);
    expect(await getWorkItem(first, "acme-1")).toMatchObject({
      state: "running",
      recoveryAttempts: 0,
    });
  });

  test("a returning old worker cannot finish or stop the new attempt", async () => {
    const [db] = await twoStores();
    const runId = await abandonedRun(db, "acme-1");
    await holdItemJob(db, "acme-1", { by: "acme-new", now: DEAD_AT, until: NOW + 30_000 });
    await liveRunnerWork(db, runId, 2);
    const attempt = await authority(db);
    const item = await getWorkItem(db, "acme-1");

    expect(await db.transaction((q) => finishRunnerWorkSteps(q, runId, 1, NOW))).toBe(0);
    await prepareShutdown(db, NOW, undefined, "acme-old");

    expect(await authority(db)).toEqual(attempt);
    expect((await getRun(db, runId))?.status).toBe("active");
    expect(await getWorkItem(db, "acme-1")).toMatchObject({
      state: item!.state,
      version: item!.version,
    });
  });
});

test.each(["running_leased", "verifying_leased"] as const)(
  "two workers close %s once and preserve the pending question",
  async (id) => {
    const [a, b] = await twoStores();
    await seedFixture(a, id, DEAD_AT);
    await seedFixture(a, "awaiting_input", DEAD_AT);
    const item = (await getWorkItem(a, id))!;
    const waiting = await factsOf(b, "awaiting_input");
    expect(waiting.questions).toBe(1);
    const at = NOW + HOUR;
    const closed = await Promise.all([
      closeExpiredRunnerLeases(a, at),
      closeExpiredRunnerLeases(b, at + 1),
    ]);
    expect(closed.flat()).toEqual([item.currentRunId!]);
    const current = async (db: Db, now: number) =>
      progressJobs(db, (await getWorkItem(db, id))!, now);
    const jobs = await current(b, at + 1);
    expect(jobs.map((j) => j.queue)).toEqual([
      id === "running_leased" ? JOB_KIND.resume : JOB_KIND.reverify,
    ]);
    for (const [store, time] of [
      [a, at + 2],
      [b, at + 3],
    ] as const) {
      await recoverOnStartup(store, time);
      expect(await closeExpiredRunnerLeases(store, time)).toEqual([]);
      expect(await current(store, time)).toEqual(jobs);
      expect(await getWorkItem(store, id)).toMatchObject({
        currentRunId: item.currentRunId,
        checkpoint: item.checkpoint,
        state: id === "running_leased" ? "recovering" : "verifying",
      });
      expect(await factsOf(store, "awaiting_input")).toMatchObject({
        state: waiting.state,
        version: waiting.version,
        questions: 1,
        liveJobs: waiting.liveJobs,
      });
      expect(await violations(store, time)).toEqual([]);
    }
  },
);
