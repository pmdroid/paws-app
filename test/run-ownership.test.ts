import { describe, expect, test } from "bun:test";
import { FakeClock, JOB_KIND, type Checkpoint } from "../src/core";
import {
  beginImplementRun,
  enqueueJob,
  getJob,
  getRun,
  getWorkItem,
  heartbeatInstance,
  insertQueuedItem,
  JobLoop,
  listJobs,
  prepareShutdown,
  recoverOnStartup,
  registerInstance,
  type Db,
} from "../src/db";
import { holdItemJob, jobHolder, leaseJobTo } from "./held-job";
import { tempHome } from "./helpers";
import { seed } from "./pglite-fixtures";
import { pgliteServer, tempStore } from "./pglite";
import { waitFor } from "./wait-for";

const ROOT = new URL("..", import.meta.url).pathname;
const checkpoint: Checkpoint = { phase: "running", wipCommit: "wip", turn: 1, baseSha: "base" };

const instance = async (db: Db, host: string) =>
  (await registerInstance(db, { role: "all", host, version: null, now: 0 })).id;

async function workingItem(db: Db, id: string, held?: Parameters<typeof holdItemJob>[2]) {
  await insertQueuedItem(db, { id, sessionKey: `${id}-session`, now: held?.now ?? 0 });
  const { run } = await beginImplementRun(db, id, held?.now ?? 0, checkpoint);
  return { runId: run.id, job: held && (await holdItemJob(db, id, held)) };
}

async function resumeJobs(db: Db, itemId: string) {
  return (await listJobs(db)).filter(
    (job) =>
      job.queue === JOB_KIND.resume && (job.payload as { itemId?: string }).itemId === itemId,
  );
}

describe("the lease of the item's job", () => {
  test("a starting control plane leaves an item alone whose job another one holds and recovers one without a job", async () => {
    const { db, close } = await tempStore();
    try {
      const [a, b] = [await instance(db, "acme-a"), await instance(db, "acme-b")];
      const held = await workingItem(db, "acme-1", { by: a, until: 30_000, now: 0 });
      await workingItem(db, "acme-2");
      expect(await recoverOnStartup(db, 1_000, { instanceId: b })).toEqual([
        { type: "resume", freshSession: true, checkpoint },
      ]);
      expect(await getWorkItem(db, "acme-1")).toMatchObject({
        state: "running",
        recoveryAttempts: 0,
      });
      expect(await resumeJobs(db, "acme-1")).toEqual([]);
      expect(await jobHolder(db, held.job!)).toBe(a);
      expect(await getWorkItem(db, "acme-2")).toMatchObject({
        state: "recovering",
        recoveryAttempts: 1,
      });
      expect(await resumeJobs(db, "acme-2")).toHaveLength(1);
    } finally {
      await close();
    }
  });

  test("a killed control plane's job goes to one live one within its lease, once", async () => {
    const { db, close } = await tempStore();
    const clock = new FakeClock(0);
    try {
      const [a, b, c] = await Promise.all(
        ["acme-a", "acme-b", "acme-c"].map((host) => instance(db, host)),
      );
      const { job } = await workingItem(db, "acme-1", { by: a!, until: 30_000, now: 0 });
      const claims: { by: string; job: number; at: number }[] = [];
      const loops = [b!, c!].map((id) => {
        const loop = new JobLoop(db, clock, { workerId: id });
        loop.register(JOB_KIND.start, (claimed) => {
          claims.push({ by: id, job: claimed.id, at: clock.now() });
        });
        return loop;
      });
      while (clock.now() <= 120_000) {
        for (const id of [b!, c!]) await heartbeatInstance(db, id, clock.now());
        await recoverOnStartup(db, clock.now(), { instanceId: b! });
        await Promise.all(loops.map((loop) => loop.tick([JOB_KIND.start])));
        clock.advance(5_000);
        if (claims.length > 0) break;
      }
      expect(claims).toEqual([{ by: claims[0]!.by, job: job!, at: 30_000 }]);
      expect(await getWorkItem(db, "acme-1")).toMatchObject({
        state: "running",
        recoveryAttempts: 0,
      });
      expect(await resumeJobs(db, "acme-1")).toEqual([]);
    } finally {
      await close();
    }
  });

  test("a clean stop leaves the items that a job drives and releases one without a job", async () => {
    const { db, close } = await tempStore();
    try {
      const a = await instance(db, "acme-a");
      await instance(db, "acme-b");
      const mine = await workingItem(db, "acme-1", { by: a, until: 30_000, now: 0 });
      const waiting = await workingItem(db, "acme-2");
      await enqueueJob(db, { queue: JOB_KIND.resume, payload: { itemId: "acme-2" }, now: 0 });
      const lost = await workingItem(db, "acme-3");
      await seed(db, (q) => q.orm.update(q.t.workItem).set({ recoveryAttempts: 1 }));

      await prepareShutdown(db, 1_000, undefined, a);

      const now = async (id: string, runId: string) => {
        const item = (await getWorkItem(db, id))!;
        return [item.state, item.recoveryAttempts, (await getRun(db, runId))?.status];
      };
      expect(await now("acme-1", mine.runId)).toEqual(["running", 1, "active"]);
      expect(await now("acme-2", waiting.runId)).toEqual(["running", 1, "active"]);
      expect(await now("acme-3", lost.runId)).toEqual(["recovering", 0, "lost"]);
    } finally {
      await close();
    }
  });
});

function spawnPaws(home: string, url: string) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    PAWS_DATABASE_URL: url,
    PAWS_HOME: home,
    PAWS_PORT: "0",
    PAWS_HOST: "127.0.0.1",
  };
  for (const key of Object.keys(env))
    if (key.startsWith("LINEAR_") || key === "PAWS_EXECUTION" || key === "PAWS_PUBLIC_URL")
      delete env[key];
  return Bun.spawn(["bun", "src/index.ts"], { cwd: ROOT, env, stdout: "pipe", stderr: "pipe" });
}

async function readyInstance(proc: ReturnType<typeof spawnPaws>): Promise<string> {
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const match = /paws ready · (http:\/\/127\.0\.0\.1:\d+)/.exec(text);
    if (match) {
      reader.releaseLock();
      const health = (await (await fetch(`${match[1]}/health`)).json()) as { instance: string };
      return health.instance;
    }
    const chunk = await reader.read();
    if (chunk.done) break;
    text += decoder.decode(chunk.value);
  }
  throw new Error(`Paws did not print ready: ${text}`);
}

describe("the lease of the item's job across two Paws processes", () => {
  test("B leaves the item that A works on alone at start, and goes on with its job after A stops", async () => {
    const home = tempHome();
    const server = await pgliteServer();
    const first = spawnPaws(home, server.url);
    let second: ReturnType<typeof spawnPaws> | null = null;
    const db = server.store;
    try {
      const a = await readyInstance(first);
      const now = Date.now();
      const held = { by: a, until: now + 600_000, now };
      const { runId, job } = await workingItem(db, "acme-1", held);

      second = spawnPaws(home, server.url);
      const b = await readyInstance(second);
      expect(await getWorkItem(db, "acme-1")).toMatchObject({
        state: "running",
        recoveryAttempts: 0,
      });
      expect(await resumeJobs(db, "acme-1")).toEqual([]);
      expect(await jobHolder(db, job!)).toBe(a);

      first.kill("SIGTERM");
      expect(await first.exited).toBe(0);
      expect((await getRun(db, runId))?.status).toBe("active");
      expect((await getWorkItem(db, "acme-1"))?.state).toBe("running");

      const holders = new Set<string | undefined>();
      await leaseJobTo(db, job!, a, Date.now());
      await waitFor(
        async () => {
          holders.add(await jobHolder(db, job!));
          return (await getJob(db, job!))!.attempts > 1;
        },
        { timeoutMs: 20_000, what: "the second Paws to claim the job" },
      );
      expect([...holders].filter((id) => id !== undefined && id !== a && id !== b)).toEqual([]);
    } finally {
      first.kill("SIGKILL");
      second?.kill("SIGKILL");
      await Promise.all([first.exited, second?.exited]);
      await server.close();
    }
  }, 60_000);
});
