import { afterEach, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { JOB_KIND, type Checkpoint, type StartupDecision } from "../src/core";
import {
  beginImplementRun,
  claimRun,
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
  runOwner,
  takeOverGoneRuns,
  type Db,
  type InstanceRole,
} from "../src/db";
import { recoverRunnerWorkStall } from "../src/runner-work";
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

function instance(db: Db, role: InstanceRole, host: string, now: number) {
  return registerInstance(db, { role, host, version: null, now });
}

async function abandonedRun(db: Db, itemId: string, owner: string): Promise<string> {
  await insertQueuedItem(db, { id: itemId, sessionKey: `${itemId}-session`, now: DEAD_AT });
  const { run } = await beginImplementRun(db, itemId, DEAD_AT, checkpoint);
  await claimRun(db, run.id, owner);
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

describe("run takeover", () => {
  test("a web process leaves a dead worker's run, attempts, jobs and leases alone", async () => {
    const [db] = await twoStores();
    const worker = await instance(db, "worker", "acme-worker", DEAD_AT);
    const runId = await abandonedRun(db, "acme-1", worker.id);
    await liveRunnerWork(db, runId);
    const before = await authority(db);
    const web = await instance(db, "web", "acme-web", NOW);

    expect(await recoverOnStartup(db, NOW, undefined, web.id, { role: "web" })).toEqual([]);
    expect(await takeOverGoneRuns(db, web.id, NOW, { role: "web" })).toEqual([]);

    expect(await runOwner(db, runId)).toBe(worker.id);
    expect(await getWorkItem(db, "acme-1")).toMatchObject({
      state: "running",
      recoveryAttempts: 0,
    });
    expect(await resumes(db, "acme-1")).toEqual([]);
    expect(await authority(db)).toEqual(before);
  });

  const contenders: {
    name: string;
    second: (db: Db, id: string, beforeClaim: () => Promise<void>) => Promise<StartupDecision[]>;
  }[] = [
    {
      name: "another worker's startup recovery",
      second: (db, id, beforeClaim) =>
        recoverOnStartup(db, NOW, undefined, id, { role: "worker", beforeClaim }),
    },
    {
      name: "the run.takeover job on another worker",
      second: (db, id, beforeClaim) =>
        takeOverGoneRuns(db, id, NOW, { role: "worker", beforeClaim }),
    },
  ];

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

  for (const contender of contenders)
    for (const scenario of runners)
      test(`a worker's startup recovery races ${contender.name} with ${scenario.runner}: one claims the run and decides once`, async () => {
        const [first, second] = await twoStores();
        const dead = await instance(first, "worker", "acme-dead", DEAD_AT);
        const runId = await abandonedRun(first, "acme-1", dead.id);
        if (scenario.runner === "a live runner") await liveRunnerWork(first, runId);
        const a = await instance(first, "worker", "acme-a", NOW);
        const b = await instance(second, "worker", "acme-b", NOW);
        const bothObserved = barrier(2);

        const decisions = await Promise.all([
          recoverOnStartup(first, NOW, undefined, a.id, {
            role: "worker",
            beforeClaim: bothObserved,
          }),
          contender.second(second, b.id, bothObserved),
        ]);

        expect(decisions.flat()).toEqual([scenario.decision]);
        const winner = decisions[0]!.length === 1 ? a.id : b.id;
        expect(await runOwner(first, runId)).toBe(winner);
        expect(await getWorkItem(first, "acme-1")).toMatchObject(scenario.item);
        expect(await resumes(first, "acme-1")).toHaveLength(1);
        if (scenario.runner === "a live runner") {
          expect((await getRun(first, runId))?.status).toBe("active");
          expect(await authority(first)).toEqual([
            expect.objectContaining({ run_id: runId, generation: 1, ended_at: null }),
          ]);
        }
      });

  test("a returning old owner cannot finish, stop or extend the new attempt", async () => {
    const [db] = await twoStores();
    const old = await instance(db, "worker", "acme-old", DEAD_AT);
    const runId = await abandonedRun(db, "acme-1", old.id);
    await liveRunnerWork(db, runId);
    const unrelated = await abandonedRun(db, "acme-2", old.id);
    const current = await instance(db, "worker", "acme-new", NOW);
    const web = await instance(db, "web", "acme-web", NOW);
    await takeOverGoneRuns(db, current.id, NOW, { role: "worker" });
    expect(await runOwner(db, runId)).toBe(current.id);
    await db.run((q) =>
      q.exec(q.orm.delete(q.t.runnerWorkGrant).where(sql`${q.t.runnerWorkGrant.runId} = ${runId}`)),
    );
    await db.run((q) =>
      q.exec(q.orm.delete(q.t.runnerWork).where(sql`${q.t.runnerWork.runId} = ${runId}`)),
    );
    await liveRunnerWork(db, runId, 2);
    const attempt = await authority(db);
    const item = await getWorkItem(db, "acme-1");

    expect(await db.transaction((q) => finishRunnerWorkSteps(q, runId, 1, NOW))).toBe(0);
    await prepareShutdown(db, NOW, undefined, old.id);
    await recoverRunnerWorkStall(db, NOW - 1, 120_000, old.id);
    await recoverRunnerWorkStall(db, NOW - 1, 120_000, web.id);

    expect(await authority(db)).toEqual(attempt);
    expect((await getRun(db, runId))?.status).toBe("active");
    expect(await getWorkItem(db, "acme-1")).toMatchObject({
      state: item!.state,
      version: item!.version,
    });
    expect(await runOwner(db, unrelated)).toBe(current.id);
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
