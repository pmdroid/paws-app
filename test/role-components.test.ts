import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { and, eq, gt, isNotNull } from "drizzle-orm";
import { JOB_KIND, type Checkpoint } from "../src/core";
import {
  beginImplementRun,
  claimRun,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  roleComponents,
  runOwner,
  RUN_TAKEOVER_JOB,
  type Db,
  type InstanceRole,
} from "../src/db";
import { startFakeS3 } from "./fake-s3";
import { tempHome } from "./helpers";
import { pgliteServer } from "./pglite";
import { waitFor } from "./wait-for";

const ROOT = new URL("..", import.meta.url).pathname;
const STRIPPED =
  /^(LINEAR_|PAWS_S3_|PAWS_SECRET_KEY$|PAWS_DATABASE_URL$|PAWS_STORAGE$|PAWS_ROLE$|PAWS_EXECUTION$|PAWS_PUBLIC_URL$|PAWS_PUBLIC_DASHBOARD$)/;
const checkpoint: Checkpoint = { phase: "running", wipCommit: "wip", turn: 1, baseSha: "base" };

type Spawned = Bun.Subprocess<"ignore", "pipe", "pipe">;
type Started = { proc: Spawned; url: string; home: string; id: string };

describe("role components", () => {
  const s3 = startFakeS3();
  const key = randomBytes(32).toString("base64");
  const running: Spawned[] = [];
  let database: Awaited<ReturnType<typeof pgliteServer>>;

  beforeAll(async () => {
    database = await pgliteServer();
  });
  afterEach(async () => {
    const procs = running.splice(0);
    for (const proc of procs) proc.kill("SIGKILL");
    await Promise.all(procs.map((proc) => proc.exited));
  });
  afterAll(async () => {
    await database.close();
    s3.stop();
  });

  function spawnPaws(role: InstanceRole, host = "127.0.0.1"): { proc: Spawned; home: string } {
    const home = tempHome();
    const env: Record<string, string | undefined> = {};
    for (const [name, value] of Object.entries(process.env))
      if (!STRIPPED.test(name)) env[name] = value;
    Object.assign(env, s3.env, {
      PAWS_HOME: home,
      PAWS_PORT: "0",
      PAWS_HOST: host,
      PAWS_ROLE: role,
      PAWS_DATABASE_URL: database.url,
      PAWS_SECRET_KEY: key,
      PAWS_STORAGE: "shared",
      PAWS_SIGN_IN: "local",
    });
    const proc = Bun.spawn(["bun", "src/index.ts"], {
      cwd: ROOT,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    running.push(proc);
    return { proc, home };
  }

  async function readyUrl(proc: Spawned): Promise<string> {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let text = "";
    for (;;) {
      const match = /paws ready · (https?:\/\/[^\s]+:\d+)/.exec(text);
      if (match) {
        reader.releaseLock();
        return match[1]!;
      }
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value);
    }
    throw new Error(`Paws did not print ready: ${text}${await new Response(proc.stderr).text()}`);
  }

  async function instanceOf(pid: number): Promise<string> {
    const row = await database.store.run((q) =>
      q.one(
        q.orm.select({ id: q.t.instance.id }).from(q.t.instance).where(eq(q.t.instance.pid, pid)),
      ),
    );
    return row!.id;
  }

  async function start(role: InstanceRole, host?: string): Promise<Started> {
    const { proc, home } = spawnPaws(role, host);
    const url = await readyUrl(proc);
    return { proc, url, home, id: await instanceOf(proc.pid) };
  }

  async function health(url: string) {
    const response = await fetch(`${url}/health`);
    return (await response.json()) as {
      role: string | null;
      instance: string | null;
      checks: { jobProgress?: { status: string; reason?: string } };
    };
  }

  async function holders(store: Db) {
    const [jobs, outbox, runs, reservations] = await Promise.all([
      store.run((q) =>
        q.all(
          q.orm
            .selectDistinct({ id: q.t.job.lockedBy })
            .from(q.t.job)
            .where(isNotNull(q.t.job.lockedBy)),
        ),
      ),
      store.run((q) =>
        q.all(
          q.orm
            .selectDistinct({ id: q.t.outbox.lockedBy })
            .from(q.t.outbox)
            .where(isNotNull(q.t.outbox.lockedBy)),
        ),
      ),
      store.run((q) =>
        q.all(
          q.orm
            .selectDistinct({ id: q.t.run.ownerInstance })
            .from(q.t.run)
            .where(isNotNull(q.t.run.ownerInstance)),
        ),
      ),
      store.run((q) =>
        q.all(
          q.orm
            .selectDistinct({ id: q.t.runnerReservation.instanceId })
            .from(q.t.runnerReservation),
        ),
      ),
    ]);
    return [...jobs, ...outbox, ...runs, ...reservations].map(({ id }) => id!);
  }

  test("each role starts only its own components; all starts both", () => {
    expect(roleComponents("web")).toEqual({ web: true, worker: false });
    expect(roleComponents("worker")).toEqual({ web: false, worker: true });
    expect(roleComponents("all")).toEqual({ web: true, worker: true });
  });

  test("web beside two workers with empty homes holds no lease, and a killed worker's run moves to the other once", async () => {
    const store = database.store;
    const first = await start("worker", "0.0.0.0");
    const second = await start("worker", "0.0.0.0");
    let web = await start("web");

    for (const worker of [first, second]) {
      expect(new URL(worker.url).hostname).toBe("127.0.0.1");
      expect((await fetch(`${worker.url}/dashboard`)).status).toBe(404);
      expect((await fetch(`${worker.url}/api/issues`)).status).toBe(404);
      const report = await health(worker.url);
      expect(report).toMatchObject({ role: "worker", instance: worker.id });
      expect(report.checks.jobProgress?.reason).not.toBe("not_observed");
    }
    expect(await health(web.url)).toMatchObject({ role: "web", instance: web.id });
    expect((await health(web.url)).checks.jobProgress).toEqual({
      status: "skipped",
      reason: "not_observed",
    });

    const now = Date.now();
    await insertQueuedItem(store, { id: "acme-1", sessionKey: "acme-1-session", now });
    const { run } = await beginImplementRun(store, "acme-1", now, checkpoint);
    await claimRun(store, run.id, first.id);

    const seen = new Set<string>();
    const sample = async () => {
      for (const id of await holders(store)) seen.add(id);
    };
    await sample();
    expect(seen.has(first.id)).toBe(true);

    web.proc.kill("SIGTERM");
    expect(await web.proc.exited).toBe(0);
    const replaced = web;
    web = await start("web");
    expect(web.id).not.toBe(replaced.id);
    const dashboard = await fetch(`${web.url}/dashboard`);
    expect(dashboard.status).toBe(200);
    expect(await dashboard.text()).toContain("Paws");
    expect(await runOwner(store, run.id)).toBe(first.id);

    first.proc.kill("SIGKILL");
    await first.proc.exited;
    await takeoverNow(store);
    await waitFor(
      async () => {
        await sample();
        return (await runOwner(store, run.id)) === second.id;
      },
      { timeoutMs: 20_000, what: "the second worker to take over the run" },
    );
    await takeoverNow(store);
    await waitFor(
      async () => {
        await sample();
        const takeover = await store.run((q) =>
          q.one(
            q.orm
              .select({ runAt: q.t.job.runAt })
              .from(q.t.job)
              .where(and(eq(q.t.job.jobKey, RUN_TAKEOVER_JOB), eq(q.t.job.status, "pending"))),
          ),
        );
        return (takeover?.runAt ?? 0) > Date.now();
      },
      { timeoutMs: 20_000, what: "the second takeover pass" },
    );

    expect((await getWorkItem(store, "acme-1"))!.recoveryAttempts).toBe(1);
    const resumes = (await listJobs(store)).filter(
      (job) =>
        job.queue === JOB_KIND.resume && (job.payload as { itemId?: string }).itemId === "acme-1",
    );
    expect(resumes).toHaveLength(1);
    expect(await runOwner(store, run.id)).toBe(second.id);
    expect((await fetch(`${web.url}/dashboard`)).status).toBe(200);

    expect(seen.has(replaced.id)).toBe(false);
    expect(seen.has(web.id)).toBe(false);
    expect([...seen].some((id) => id.includes(replaced.id) || id.includes(web.id))).toBe(false);
    for (const started of [first, second, replaced, web]) {
      expect(existsSync(join(started.home, "secrets", ".envelope-key"))).toBe(false);
      expect(existsSync(join(started.home, "pglite"))).toBe(false);
    }
  }, 90_000);

  test("all serves the dashboard and runs the job loop in one process", async () => {
    const all = await start("all");
    expect((await fetch(`${all.url}/dashboard`)).status).toBe(200);
    await waitFor(async () => (await health(all.url)).checks.jobProgress?.reason !== "starting", {
      timeoutMs: 15_000,
      what: "the job loop to poll",
    });
    expect(await health(all.url)).toMatchObject({ role: "all", instance: all.id });
    expect((await health(all.url)).checks.jobProgress?.reason).not.toBe("not_observed");
  }, 40_000);
});

function takeoverNow(store: Db) {
  const now = Date.now();
  return store.run((q) =>
    q.exec(
      q.orm
        .update(q.t.job)
        .set({ runAt: now })
        .where(
          and(
            eq(q.t.job.jobKey, RUN_TAKEOVER_JOB),
            eq(q.t.job.status, "pending"),
            gt(q.t.job.runAt, now),
          ),
        ),
    ),
  );
}
