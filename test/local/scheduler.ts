import { TEST_AGENTS, openStoreWithAgents } from "../agent-facts";
import assert from "node:assert/strict";
import { TEST_VMS } from "../vm-providers";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { count as rows, eq, sql, type SQL } from "drizzle-orm";
import {
  applyWorkItemEvent,
  bindWorkItemRepository,
  insertRun,
  claimNextJob,
  completeJob,
  enqueueJob,
  getJob,
  JobLoop,
  openPostgres,
  postgresDb,
  syncSteps,
  type Db,
  type Q,
} from "../../src/db";
import { JOB_KIND, type WorkItemState } from "../../src/core";
import {
  createAdmission,
  dispatch,
  registerScheduler,
  type ItemAdmission,
} from "../../src/scheduler";
import { pgliteServer, tempStore } from "../pglite";
import { saveSchedulingContext } from "../scheduling-context";

const repository = { owner: "owner", repo: "repo", remoteUrl: "https://example.invalid/repo.git" };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

if (process.argv[2] === "--contender") {
  const root = process.argv[3]!,
    contender = process.argv[4]!;
  try {
    const url = readFileSync(join(root, "database-url"), "utf8");
    const pg = openPostgres(url);
    const db = postgresDb(pg, TEST_AGENTS, TEST_VMS);
    await db.orm.execute(sql`select 1`);
    writeFileSync(join(root, `ready-${contender}`), "");
    const deadline = Date.now() + 15_000;
    while (!existsSync(join(root, "go"))) {
      if (Date.now() > deadline) throw new Error("Scheduler contender gate timed out");
      await pause(5);
    }
    const admitted = await dispatch(db, { now: 1000, admission: createAdmission({ db }) });
    writeFileSync(join(root, `result-${contender}.json`), JSON.stringify(admitted));
    await pg.$client.close();
  } catch (error) {
    process.stderr.write(`Scheduler contender ${contender} failed: ${Bun.inspect(error)}\n`);
    process.exitCode = 1;
  }
}
export function spawnContender(directory: string, contender: number) {
  return Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      import.meta.filename,
      "--contender",
      directory,
      `${contender}`,
    ],
    {
      env: { PATH: process.env["PATH"], HOME: directory, TMPDIR: directory },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
}

export async function contenderExited(child: ReturnType<typeof spawnContender>): Promise<void> {
  const [exit, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  assert.equal(
    exit,
    0,
    `Scheduler contender exited ${exit} (signal ${child.signalCode ?? "none"})\n` +
      `stderr: ${stderr || "(empty)"}\nstdout: ${stdout || "(empty)"}`,
  );
}

type Observe = (name: string, passed: boolean, observed: unknown) => void;
const observer = (observe: Observe) => (name: string, value: unknown) => observe(name, true, value);
const dispatchReady = (db: Db, now: number, admission: ItemAdmission = createAdmission({ db })) =>
  dispatch(db, { now, admission });
const onlyStarts = (db: Db, only: string) => {
  const admission = createAdmission({ db });
  const decide = (itemId: string) =>
    itemId === only ? ({ ok: true } as const) : ({ ok: false, held: "blocked" } as const);
  return {
    ...admission,
    canStart: async (itemId: string) => decide(itemId),
    steps: {
      ...admission.steps,
      canStart: (_q: Q, itemId: string) => syncSteps(() => decide(itemId)),
    },
  };
};
const fill = async (
  db: Db,
  name: string,
  count: number,
  paths: (index: number) => string[] = (index) => [`src/task-${index}`],
) => {
  // Why: It loads the whole orchestrator, which would slow the start of twenty contenders.
  const { insertSavedWork } = await import("../saved-work-item");
  const ids = Array.from({ length: count }, (_, index) => `${name}-${index}`);
  for (const [index, id] of ids.entries()) {
    await insertSavedWork(db, { id, issueKey: id, now: index });
    await bindWorkItemRepository(db, id, repository);
    await saveSchedulingContext(db, { itemId: id, projectId: "project", paths: paths(index) });
  }
  return ids;
};
const setup = async (name: string, count: number, paths?: (index: number) => string[]) => {
  const { db, close } = await tempStore();
  return { db, close, ids: await fill(db, name, count, paths) };
};
const count = (db: Db, table: "job" | "schedulerAdmission") =>
  db.run(function* (q) {
    const [row] = yield* q.all(q.orm.select({ n: rows() }).from(q.t[table]));
    return row!.n;
  });
const jobStatus = (db: Db) =>
  db.run(function* (q) {
    return (yield* q.one(q.orm.select({ status: q.t.job.status }).from(q.t.job)))!.status;
  });
const setState = (db: Db, id: string, state: WorkItemState) =>
  db.run((q) => q.exec(q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, id))));
const blockItem = (db: Db, blocker: string, blocked: string) =>
  db.run((q) =>
    q.exec(
      q.orm.insert(q.t.workDependency).values({
        blockerKind: "item",
        blockerRef: blocker,
        blockedKind: "item",
        blockedRef: blocked,
      }),
    ),
  );
const execute = (db: Db, query: SQL) => db.orm.execute(query);
const failedWith = (pattern: RegExp) => (error: unknown) => {
  assert.match(`${String(error)} ${String((error as Error).cause)}`, pattern);
  return true;
};
const competingServer = async () => {
  const server = await pgliteServer(process.env, { maxConnections: 32 });
  await fill(server.store, "competing", 20);
  return server;
};

export async function probeSchedulerAdmission(root: string, observe: Observe) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const observed = observer(observe);
  {
    const directory = join(root, "competing");
    mkdirSync(directory, { recursive: true });
    const server = await competingServer();
    const db = server.store;
    writeFileSync(join(directory, "database-url"), server.url);
    const children = Array.from({ length: 20 }, (_, index) => spawnContender(directory, index));
    try {
      const deadline = Date.now() + 15_000;
      while (readdirSync(directory).filter((name) => name.startsWith("ready-")).length !== 20) {
        const exited = children.find((child) => child.exitCode !== null);
        if (exited) await contenderExited(exited);
        if (Date.now() > deadline) throw new Error("Contenders did not become ready");
        await pause(5);
      }
      writeFileSync(join(directory, "go"), "");
      await Promise.all(children.map(contenderExited));
      assert.equal(await count(db, "schedulerAdmission"), 20);
      assert.equal(await count(db, "job"), 20);
      observed("Twenty processes atomically admit every ready item once", {
        admissions: await count(db, "schedulerAdmission"),
        jobs: await count(db, "job"),
      });
    } finally {
      for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
      await Promise.all(children.map((child) => child.exited));
      await server.close();
    }
  }
}

export async function probeSchedulerReservations(observe: Observe) {
  const observed = observer(observe);
  const server = await competingServer();
  const db = server.store;
  try {
    assert.equal(
      (await dispatch(db, { now: 1000, admission: createAdmission({ db }) })).length,
      20,
    );
    const first = (await claimNextJob(db, { now: 1000, queues: [JOB_KIND.start] }))!;
    assert(first);
    await applyWorkItemEvent(db, (first.payload as { itemId: string }).itemId, "dispatched");
    const { store: secondDb, close: closeSecond } = await openStoreWithAgents({
      url: server.url,
      pgliteDir: "",
    });
    const second = (await claimNextJob(secondDb, {
      now: 1000,
      queues: [JOB_KIND.start],
    }))!;
    assert(second);
    assert.notEqual(second.id, first.id);
    const firstId = (first.payload as { itemId: string }).itemId;
    const resume = await enqueueJob(db, {
      queue: JOB_KIND.resume,
      payload: { itemId: firstId },
      now: 1000,
    });
    assert.equal(await claimNextJob(secondDb, { now: 1000, queues: [JOB_KIND.resume] }), null);
    observed("Reserved jobs claim concurrently but the same item cannot resume twice", {
      first: first.id,
      second: second.id,
      resume,
    });
    await closeSecond();
    const { store: reopened, close: closeReopened } = await openStoreWithAgents({
      url: server.url,
      pgliteDir: "",
    });
    assert.deepEqual(await dispatchReady(reopened, 1001), []);
    assert.equal(await count(reopened, "schedulerAdmission"), 20);
    observed("Restart retains queued or active reservations", {
      admissions: await count(reopened, "schedulerAdmission"),
    });
    await closeReopened();
  } finally {
    await server.close();
  }
}

export async function probeSchedulerFootprints(observe: Observe) {
  const observed = observer(observe);
  for (const [name, paths] of [
    ["overlap", (index: number) => [index ? "src/shared/file.ts" : "src/shared/**"]],
    ["hot", (index: number) => [index ? "packages/other/package.json" : "bun.lock"]],
    ["unknown", () => []],
  ] as const) {
    const { db, ids, close } = await setup(name, 2, paths);
    assert.equal((await dispatchReady(db, 1000)).length, 2);
    const first = (await claimNextJob(db, { now: 1000, queues: [JOB_KIND.start] }))!;
    const second = (await claimNextJob(db, { now: 1000, queues: [JOB_KIND.start] }))!;
    assert.notEqual(first.id, second.id);
    const id = (first.payload as { itemId: string }).itemId;
    await setState(db, id, "merged");
    assert(await completeJob(db, first, 1001));
    assert.equal((await dispatchReady(db, 1001)).length, 0);
    observed(`${name} footprints execute independently in separate task workspaces`, { ids });
    await close();
  }
  {
    for (const glob of ["src*", "package*.json", "ab*"]) {
      const { db, close } = await setup(`root-glob-${glob.replaceAll("*", "")}`, 2, (index) => [
        index ? glob.replace("*", "concrete") : glob,
      ]);
      assert.equal((await dispatchReady(db, 1000)).length, 2);
      await close();
    }
    observed("Root-segment globs do not serialize private task workspaces", {
      globs: ["src*", "package*.json", "ab*"],
    });
  }
}

export async function probeSchedulerLocks(observe: Observe) {
  const observed = observer(observe);
  {
    const { db, ids, close } = await setup("claimed-retraction", 2, () => ["src/shared"]);
    assert.deepEqual(await dispatchReady(db, 1000), ids);
    const claimed = (await claimNextJob(db, { now: 1000, queues: [JOB_KIND.start] }))!;
    const first = (claimed.payload as { itemId: string }).itemId;
    const canDispatchDelegation = (delegationId: string) => delegationId !== `work-${first}`;
    assert.deepEqual(
      await dispatchReady(db, 1001, createAdmission({ db, authority: canDispatchDelegation })),
      [],
    );
    assert.equal((await getJob(db, claimed.id))!.status, "running");
    assert.equal((await getJob(db, claimed.id))!.lockedBy, claimed.lockedBy);
    assert.equal(await count(db, "schedulerAdmission"), 2);
    assert(await completeJob(db, claimed, 1002));
    assert.deepEqual(
      await dispatchReady(db, 1002, createAdmission({ db, authority: canDispatchDelegation })),
      [],
    );
    assert.equal(await count(db, "schedulerAdmission"), 1);
    observed("A claimed start retains its locks until the actual job holder releases", {
      claimed: claimed.id,
    });
    await close();
  }
  {
    for (const running of [false, true]) {
      const { db, ids, close } = await setup(`stale-start-${running}`, 1);
      await dispatchReady(db, 1000);
      if (running)
        assert(await claimNextJob(db, { now: 1000, leaseMs: 10, queues: [JOB_KIND.start] }));
      await setState(db, ids[0]!, "failed");
      await dispatchReady(db, 1011);
      assert.equal(await count(db, "schedulerAdmission"), 0);
      await setState(db, ids[0]!, "queued");
      assert.equal(await claimNextJob(db, { now: 1011, queues: [JOB_KIND.start] }), null);
      assert.equal(await jobStatus(db), "cancelled");
      await close();
    }
    observed("Removing admissions cancels pending and expired starts before a later restart", {
      pending: true,
      expired: true,
    });
  }
}

export async function probeSchedulerMerges(observe: Observe) {
  const observed = observer(observe);
  {
    const { db, ids, close } = await setup("idle-merge", 2, () => ["src/shared"]);
    const firstOnly = { now: 1000, admission: onlyStarts(db, ids[0]!) };
    assert.deepEqual(await dispatch(db, firstOnly), [ids[0]!]);
    const start = (await claimNextJob(db, { now: 1000, queues: [JOB_KIND.start] }))!;
    await setState(db, ids[0]!, "merge_queue");
    assert.deepEqual(await dispatch(db, firstOnly), []);
    assert(await completeJob(db, start, 1001));
    const mergeId = await enqueueJob(db, {
      queue: `${JOB_KIND.merge}.deferred`,
      payload: { itemId: ids[0]! },
      now: 1001,
    });
    const merge = (await claimNextJob(db, {
      now: 1001,
      queues: [`${JOB_KIND.merge}.deferred`],
    }))!;
    assert.equal(merge.id, mergeId);
    assert.deepEqual(await dispatchReady(db, 1002), [ids[1]!]);
    assert.equal(await count(db, "schedulerAdmission"), 2);
    assert(await completeJob(db, merge, 1003));
    assert.deepEqual(await dispatchReady(db, 1003), []);
    const blocker = (await claimNextJob(db, { now: 1003, queues: [JOB_KIND.start] }))!;
    assert.equal((blocker.payload as { itemId: string }).itemId, ids[1]!);
    observed("A live merge admits another item with an overlapping footprint", {
      originalStart: start.id,
      joinedMerge: merge.id,
      blockerStart: blocker.id,
    });
    await close();
  }
  {
    for (const status of ["active", "provisioning"] as const) {
      const { db, ids, close } = await setup(`merge-run-${status}`, 2, () => ["src/shared"]);
      assert.deepEqual(await dispatch(db, { now: 1000, admission: onlyStarts(db, ids[0]!) }), [
        ids[0]!,
      ]);
      const start = (await claimNextJob(db, { now: 1000, queues: [JOB_KIND.start] }))!;
      assert(await completeJob(db, start, 1001));
      await setState(db, ids[0]!, "merge_queue");
      const run = await insertRun(db, { itemId: ids[0]!, now: 1001, status });
      assert.deepEqual(await dispatchReady(db, 1002), [ids[1]!]);
      await db.run((q) =>
        q.exec(q.orm.update(q.t.run).set({ status: "ended" }).where(eq(q.t.run.id, run.id))),
      );
      assert.deepEqual(await dispatchReady(db, 1003), []);
      await close();
    }
    observed("Active or provisioning runs do not block another ready item", {
      statuses: ["active", "provisioning"],
    });
  }
  {
    const { db, ids, close } = await setup("duplicate-issue", 2, () => []);
    await assert.rejects(
      db.run((q) =>
        q.exec(
          q.orm
            .update(q.t.workItem)
            .set({ issueExternalId: `issue-${ids[0]!}` })
            .where(eq(q.t.workItem.id, ids[1]!)),
        ),
      ),
      failedWith(/duplicate key value violates unique constraint/),
    );
    observed("Two open work items cannot hold the same source issue", { ids });
    await close();
  }
}

export async function probeSchedulerRest(observe: Observe) {
  const observed = observer(observe);
  {
    const { db, ids, close } = await setup("waiting-independent", 3, () => []);
    await setState(db, ids[0]!, "awaiting_input");
    assert.deepEqual(await dispatchReady(db, 1000), ids.slice(1));
    observed("A waiting task without live work releases capacity for two independent tasks", {
      ids,
    });
    await close();
  }
  {
    const { db, close } = await setup("rollback", 2);
    await execute(
      db,
      sql`CREATE FUNCTION fail_admission() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'injected crash'; END $$ LANGUAGE plpgsql`,
    );
    await execute(
      db,
      sql`CREATE TRIGGER fail_admission BEFORE INSERT ON scheduler_admission FOR EACH ROW EXECUTE FUNCTION fail_admission()`,
    );
    await assert.rejects(dispatchReady(db, 1000), failedWith(/injected crash/));
    assert.equal(await count(db, "job"), 0);
    assert.equal(await count(db, "schedulerAdmission"), 0);
    observed("Failure after job insertion rolls back the whole dispatch", {
      jobs: await count(db, "job"),
      admissions: await count(db, "schedulerAdmission"),
    });
    await close();
  }
  {
    const { db, ids, close } = await setup("priority", 4);
    await blockItem(db, ids[2]!, ids[3]!);
    const admitted = await dispatchReady(db, 1000);
    assert.deepEqual(admitted, [ids[2], ids[0], ids[1]]);
    observed("Critical path wins before age with deterministic ties", { admitted });
    await close();
  }
  {
    const { db, ids, close } = await setup("late-blocker", 2);
    assert.deepEqual(await dispatchReady(db, 1000, onlyStarts(db, ids[1]!)), [ids[1]!]);
    await blockItem(db, ids[0]!, ids[1]!);
    assert.deepEqual(await dispatchReady(db, 1001), [ids[0]!]);
    const jobs = await db.run((q) =>
      q.all(q.orm.select({ payload: q.t.job.payload, status: q.t.job.status }).from(q.t.job)),
    );
    const statuses = Object.fromEntries(
      jobs.map(({ payload, status }) => [(payload as { itemId: string }).itemId, status]),
    );
    assert.deepEqual(statuses, { [ids[0]!]: "pending", [ids[1]!]: "cancelled" });
    assert.equal(await count(db, "schedulerAdmission"), 1);
    observed("A blocker added later retracts the queued start of the work it holds", { statuses });
    await close();
  }
  {
    const { db, close } = await setup("effects", 2);
    assert.deepEqual(
      await dispatchReady(db, 1000, createAdmission({ db, authority: () => false })),
      [],
    );
    assert.equal(await count(db, "job"), 0);
    assert.equal((await dispatchReady(db, 1001)).length, 2);
    assert.deepEqual(
      await dispatchReady(db, 1002, createAdmission({ db, authority: () => false })),
      [],
    );
    assert.equal(await count(db, "schedulerAdmission"), 0);
    observed("Pending reconciliation effects prevent and retract queued admissions", {
      jobs: await count(db, "job"),
    });
    await close();
  }
  {
    const { db, ids, close } = await setup("unknown-project", 3);
    for (const id of ids) await saveSchedulingContext(db, { itemId: id, paths: ["src/a"] });
    await db.run((q) =>
      q.exec(
        q.orm.update(q.t.workItemRepository).set({ repo: sql`${q.t.workItemRepository.itemId}` }),
      ),
    );
    assert.equal((await dispatchReady(db, 1000)).length, 3);
    observed("Unknown project identity does not cap ready items across repositories", {
      admissions: await count(db, "schedulerAdmission"),
    });
    await close();
  }
  {
    const { db, ids, close } = await setup("draining", 2);
    await dispatchReady(db, 1000);
    await insertRun(db, { itemId: ids[0]!, now: 1000, status: "active" });
    const claimed = await claimNextJob(db, { now: 1000, queues: [JOB_KIND.start] });
    assert(claimed);
    assert.equal((claimed.payload as { itemId: string }).itemId, ids[1]);
    assert.equal(await claimNextJob(db, { now: 1000, queues: [JOB_KIND.start] }), null);
    observed("Queued restart cannot claim while its previous run is still draining", {
      claimed: claimed.id,
    });
    await close();
  }
  {
    const { db, close } = await setup("tick", 1);
    let now = 1000;
    const loop = new JobLoop(db, { now: () => now, mono: () => now });
    await registerScheduler(
      loop,
      async () => {
        await dispatchReady(db, now);
      },
      now,
    );
    const first = await loop.tick();
    assert(first);
    assert.equal((await getJob(db, first.id))!.runAt, 31_000);
    assert.equal((await getJob(db, first.id))!.fireCount, 1);
    now = 30_999;
    assert.equal(await loop.tick(), null);
    now = 31_000;
    assert.equal((await loop.tick())!.id, first.id);
    assert.equal(await count(db, "schedulerAdmission"), 1);
    assert.equal((await getJob(db, first.id))!.fireCount, 2);
    observed("A durable thirty-second scheduler tick recurs without duplicate starts", {
      tick: await getJob(db, first.id),
    });
    await close();
  }
  {
    const { db, close } = await setup("workers", 2);
    await dispatchReady(db, 1000);
    const controller = new AbortController();
    const entered: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const loop = new JobLoop(
      db,
      { now: () => 1000, mono: () => 1000 },
      { concurrency: 2, pollMs: 1 },
    );
    loop.register(JOB_KIND.start, async (job) => {
      entered.push((job.payload as { itemId: string }).itemId);
      await gate;
      controller.abort();
    });
    const running = loop.run(controller.signal);
    const deadline = Date.now() + 1000;
    try {
      while (entered.length < 2 && Date.now() < deadline) await pause(1);
      assert.equal(entered.length, 2);
    } finally {
      controller.abort();
      release();
      await running;
    }
    observed("Opted-in production job workers execute both reserved handlers together", {
      entered,
    });
    await close();
  }
}

export async function probeScheduler(root: string, observe: Observe) {
  await probeSchedulerAdmission(root, observe);
  await probeSchedulerReservations(observe);
  await probeSchedulerFootprints(observe);
  await probeSchedulerLocks(observe);
  await probeSchedulerMerges(observe);
  await probeSchedulerRest(observe);
}

if (import.meta.main && process.argv[2] !== "--contender") {
  const root = process.argv[2];
  if (!root) throw new Error("A disposable proof directory is required");
  const observations: unknown[] = [];
  await probeScheduler(root, (name, passed, observed) => {
    observations.push({ name, passed, observed });
  });
  writeFileSync(join(root, "observations.json"), JSON.stringify(observations, null, 2));
  console.log(JSON.stringify({ root, passed: observations.length }));
}
