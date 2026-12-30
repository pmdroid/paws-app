import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStoreWithAgents } from "../../test/agent-facts";
import { copyMigratedPglite, tempStore } from "../../test/pglite";
import { seed } from "../../test/pglite-fixtures";
import { NOW, workspaceWithRunners } from "../../test/runner-slot-fixture";
import { FakeClock, JOB_KIND } from "../core";
import {
  applyRunnerCloseoutStepSteps,
  applyWorkItemEvent,
  appendCloseoutOutput,
  beginImplementRun,
  claimNextJob,
  enqueueJob,
  ensureCloseoutProgress,
  getCloseoutProgress,
  getJob,
  getWorkItem,
  insertQueuedItem,
  listCloseoutRecoveries,
  listJobs,
  recoverOnStartup,
  saveCheckpoint,
  startUsagePause,
  upsertCloseoutStep,
  type Db,
  type CloseoutStepWrite,
} from "../db";
import { answerSteps, findOpenQuestion } from "../questions";
import { recoverStalledCloseout } from "./closeout-stall";
import { questionEffects } from "./question-effects";

const minute = 60_000;

async function verify(db: Db, id: string, now: number) {
  await insertQueuedItem(db, { id, sessionKey: id, now });
  await beginImplementRun(db, id, now);
  await applyWorkItemEvent(db, id, "turn_ended", { now });
  await saveCheckpoint(db, id, { phase: "verifying", baseSha: "base", wipCommit: "head" });
  return (await getWorkItem(db, id))!.currentRunId!;
}

function step(db: Db, id: string, now: number, patch: Partial<CloseoutStepWrite> = {}) {
  return upsertCloseoutStep(
    db,
    id,
    { taskId: id, head: "head", base: "base", policyPath: null, policyDigest: "digest" },
    {
      id: "independent-review",
      kind: "review",
      command: "review",
      state: "running",
      detail: null,
      attempt: 1,
      startedAt: now,
      finishedAt: null,
      timeoutSeconds: 2700,
      timedOut: false,
      timeoutReason: null,
      exitCode: null,
      truncated: false,
      logPath: null,
      evidencePath: null,
      findings: null,
      ordinal: 0,
      ...patch,
    },
    now,
  );
}

test("a held review with continuous output stops once across restart and an explicit retry gets a fresh limit", async () => {
  const root = mkdtempSync(join(tmpdir(), "quiet-review-"));
  const pgliteDir = join(root, "db");
  await copyMigratedPglite(pgliteDir);
  const open = () => openStoreWithAgents({ url: null, pgliteDir });
  let opened = await open();
  try {
    const started = Date.now() + 1000;
    const clock = new FakeClock(started);
    const id = "chatty";
    const runId = await verify(opened.store, id, started);
    const { workspace, pair } = await workspaceWithRunners(opened.store);
    const runnerId = await pair("Fox", 1, null);
    await seed(opened.store, (q) =>
      q.orm.insert(q.t.runnerWork).values({
        runId,
        runnerId,
        workspaceId: workspace.id,
        generation: 1,
        runnerFence: 0,
        commandId: "review",
        leaseUntil: started + 240 * minute,
      }),
    );
    await step(opened.store, id, started);
    const job = await enqueueJob(opened.store, {
      queue: JOB_KIND.reverify,
      payload: { itemId: id },
      now: started,
    });
    await claimNextJob(opened.store, { now: started, leaseMs: 200 * minute });
    const cancelled: string[] = [];
    const check = () =>
      recoverStalledCloseout(opened.store, {
        now: clock.now(),
        checksActivity: () => ({ running: true, since: clock.now() }),
        cancel: async (itemId) => {
          expect((await getJob(opened.store, job))?.status).toBe("cancelled");
          cancelled.push(itemId);
        },
        journal: () => {},
      });
    clock.advance(60 * minute);
    await check();
    await opened.close();
    opened = await open();
    const db = opened.store;
    clock.advance(30 * minute - 1);
    await appendCloseoutOutput(
      db,
      id,
      { taskId: id, head: "head", base: "base", policyPath: null, policyDigest: "digest" },
      "independent-review",
      "stdout",
      "still talking",
      false,
      clock.now(),
    );
    await check();
    expect(cancelled).toEqual([]);
    clock.advance(1);
    await check();
    await check();
    expect(cancelled).toEqual([id]);
    const question = await findOpenQuestion(db, id);
    expect(question?.reason).toBe("closeout_quiet");
    expect(question?.body).toContain("independent-review");
    expect(question?.body).toContain("Fox");
    expect(question?.body).toContain(new Date(started).toISOString().slice(11, 16));
    expect(question?.options).toEqual(["Retry Closeout", "Send back to the agent"]);
    expect(await listCloseoutRecoveries(db, id)).toHaveLength(1);
    await db.transaction((q) =>
      answerSteps(
        q,
        {
          sessionId: id,
          deliveryId: "retry",
          body: "Retry Closeout",
          answeredBy: "person",
          now: clock.now(),
        },
        questionEffects(db, { now: clock.now() }),
      ),
    );
    expect((await getWorkItem(db, id))?.state).toBe("verifying");
    expect(
      (await listJobs(db)).filter((j) => j.status === "pending" && j.queue === JOB_KIND.reverify),
    ).toHaveLength(1);
    clock.advance(90 * minute - 1);
    await check();
    expect(cancelled).toEqual([id]);
    clock.advance(1);
    await check();
    expect(cancelled).toEqual([id, id]);
  } finally {
    await opened.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 60000);

test("completed steps extend the limit, silent retries do not, and a two-hour command has its full time", async () => {
  const { db, close } = await tempStore();
  try {
    const clock = new FakeClock(Date.now() + 1000);
    const ids = ["steady", "silent", "long", "new-result", "check-result"];
    for (const id of ids) {
      await verify(db, id, clock.now());
      await step(
        db,
        id,
        clock.now(),
        id === "long" ? { kind: "command", timeoutSeconds: 7200 } : {},
      );
    }
    const cancelled: string[] = [];
    const check = () =>
      recoverStalledCloseout(db, {
        now: clock.now(),
        checksActivity: (id) =>
          id === "long"
            ? undefined
            : {
                running: true,
                since: clock.now(),
                resultAt: id === "check-result" ? clock.now() - minute : undefined,
              },
        cancel: async (id) => {
          cancelled.push(id);
        },
        journal: () => {},
      });
    clock.advance(45 * minute);
    await step(db, "silent", clock.now(), { state: "blocked", finishedAt: clock.now() });
    await step(db, "silent", clock.now(), { attempt: 2 });
    await step(db, "steady", clock.now(), { id: "lint", state: "passed", finishedAt: clock.now() });
    clock.advance(45 * minute);
    await step(db, "new-result", clock.now(), {
      id: "ci",
      state: "failed",
      finishedAt: clock.now(),
    });
    await check();
    expect(cancelled).toEqual(["silent"]);
    await step(db, "steady", clock.now(), { id: "test", state: "passed", finishedAt: clock.now() });
    clock.advance(30 * minute - 1);
    await check();
    expect(cancelled).toEqual(["silent"]);
    clock.advance(1);
    await check();
    expect(cancelled).toEqual(["silent", "long"]);
  } finally {
    await close();
  }
}, 60000);

test("the repository limit reaches model and failed runner waits but protects busy runners, usage pauses and host outages", async () => {
  const { db, close } = await tempStore();
  try {
    const clock = new FakeClock(Date.now() + 1000);
    const { pair } = await workspaceWithRunners(db);
    const busy = await pair("Busy", 1, null);
    for (const id of ["model", "runner", "busy", "usage", "offline", "lane"]) {
      const runId = await verify(db, id, clock.now());
      if (id === "usage")
        await startUsagePause(db, {
          runId,
          itemId: id,
          agent: "cursor",
          runnerId: null,
          pausedAt: clock.now(),
          resetsAt: null,
          resumeAt: clock.now() + 60 * minute,
        });
      if (["model", "runner", "busy"].includes(id))
        await enqueueJob(db, {
          queue: JOB_KIND.reverify,
          payload: {
            itemId: id,
            capacityWait: {
              since: clock.now(),
              attempt: 1,
              runnerIds: id === "busy" ? [busy] : [],
              reason: id === "model" ? "model unavailable" : undefined,
              runnerFault: id === "runner",
            },
          },
          now: clock.now(),
          runAt: clock.now() + 60 * minute,
        });
    }
    const cancelled: string[] = [];
    const options = {
      limits: async () => ({ closeout_quiet_minutes: 30 }),
      checksActivity: (id: string) => ({ running: true, since: clock.now(), busy: id === "lane" }),
      waiting: async (id: { id: string }) => id.id === "offline",
      cancel: async (id: string) => {
        cancelled.push(id);
      },
      journal: () => {},
    };
    clock.advance(30 * minute - 1);
    await seed(db, (q) =>
      q.orm.update(q.t.runner).set({ lastSeenAt: clock.now() }).where(eq(q.t.runner.id, busy)),
    );
    await recoverStalledCloseout(db, { now: clock.now(), ...options });
    expect(cancelled).toEqual([]);
    clock.advance(1);
    await recoverStalledCloseout(db, { now: clock.now(), ...options });
    expect(cancelled.sort()).toEqual(["model", "runner"]);
    for (const id of cancelled) expect((await findOpenQuestion(db, id))?.body).toContain(id);
    await db.transaction((q) =>
      answerSteps(
        q,
        {
          sessionId: "model",
          deliveryId: "back",
          body: "Send back to the agent",
          answeredBy: "person",
          now: clock.now(),
        },
        questionEffects(db, { now: clock.now() }),
      ),
    );
    expect((await getWorkItem(db, "model"))?.state).toBe("queued");
    expect(
      (await listJobs(db)).filter((j) => j.queue === JOB_KIND.resume && j.status === "pending"),
    ).toHaveLength(1);
  } finally {
    await close();
  }
}, 60000);

test("a completed result survives the next attempt and startup on the same head", async () => {
  const root = mkdtempSync(join(tmpdir(), "quiet-attempt-"));
  const pgliteDir = join(root, "db");
  await copyMigratedPglite(pgliteDir);
  const open = () => openStoreWithAgents({ url: null, pgliteDir });
  let opened = await open();
  try {
    const start = Date.now() + 1000;
    const clock = new FakeClock(start);
    const db = opened.store;
    const { workspace, pair } = await workspaceWithRunners(db);
    const runnerId = await pair("Fox", 4, null);
    const ids = ["command", "policy", "review"];
    for (const id of ids) {
      const runId = await verify(db, id, start);
      await seed(db, (q) =>
        q.orm.insert(q.t.runnerWork).values({
          runId,
          runnerId,
          workspaceId: workspace.id,
          generation: 1,
          runnerFence: 0,
          commandId: id,
          leaseUntil: start + 180 * minute,
        }),
      );
      await enqueueJob(db, { queue: JOB_KIND.reverify, payload: { itemId: id }, now: start });
      const at = start + 89 * minute;
      if (id === "review") {
        await step(db, id, at, { state: "passed", finishedAt: at });
        await step(db, id, at + 30_000, { attempt: 2 });
      } else {
        const identity = {
          taskId: id,
          head: "head",
          base: "base",
          policyPath: null,
          policyDigest: "first",
        };
        await ensureCloseoutProgress(db, id, identity, start, true);
        const command = { id: "lint", head: "head", kind: "command", command: "lint" };
        await db.transaction((q) =>
          applyRunnerCloseoutStepSteps(
            q,
            id,
            "head",
            {
              ...command,
              type: "finished",
              state: "failed",
              attempt: 1,
              exitCode: 1,
              durationMs: 89 * minute,
              timedOut: false,
            },
            at,
          ),
        );
        if (id === "policy")
          await ensureCloseoutProgress(db, id, { ...identity, policyDigest: "next" }, at + 1, true);
        await db.transaction((q) =>
          applyRunnerCloseoutStepSteps(
            q,
            id,
            "head",
            { ...command, type: "started", attempt: 2 },
            at + 30_000,
          ),
        );
      }
      await saveCheckpoint(db, id, { phase: "verifying", baseSha: "base", wipCommit: "head" });
    }
    await opened.close();
    opened = await open();
    clock.advance(90 * minute);
    await recoverOnStartup(opened.store, clock.now());
    const cancelled: string[] = [];
    const sweep = () =>
      recoverStalledCloseout(opened.store, {
        now: clock.now(),
        cancel: async (id) => {
          cancelled.push(id);
        },
        journal: () => {},
      });
    await sweep();
    expect(cancelled).toEqual([]);
    clock.advance(89 * minute - 1);
    await sweep();
    expect(cancelled).toEqual([]);
    clock.advance(1);
    await sweep();
    expect(cancelled.sort()).toEqual(ids);
  } finally {
    await opened.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 60000);

test("only a current busy runner wait can shield a quiet verification", async () => {
  const { db, close } = await tempStore();
  try {
    const clock = new FakeClock(NOW);
    const { pair } = await workspaceWithRunners(db);
    const busy = await pair("Busy", 1, null);
    const revoked = await pair("Removed", 1, null);
    const offline = await pair("Offline", 1, null);
    for (const [id, runner] of Object.entries({
      stale: busy,
      parked: busy,
      removed: revoked,
      offline,
      missing: "gone",
    })) {
      const runId = await verify(db, id, clock.now());
      await enqueueJob(db, {
        queue: JOB_KIND.reverify,
        payload: {
          itemId: id,
          verificationWaitRunId: id === "parked" ? runId : "old",
          capacityWait: { since: clock.now(), attempt: 1, runnerIds: [runner] },
        },
        now: clock.now(),
        runAt: clock.now() + 120 * minute,
      });
      if (runner === busy)
        await applyWorkItemEvent(db, id, "reverify_requested", { now: clock.now() });
    }
    clock.advance(90 * minute);
    await seed(
      db,
      (q) =>
        q.orm.update(q.t.runner).set({ lastSeenAt: clock.now() }).where(eq(q.t.runner.id, busy)),
      (q) =>
        q.orm
          .update(q.t.runner)
          .set({ lastSeenAt: clock.now(), revokedAt: clock.now() })
          .where(eq(q.t.runner.id, revoked)),
    );
    const cancelled: string[] = [];
    await recoverStalledCloseout(db, {
      now: clock.now(),
      checksActivity: () => ({ since: clock.now(), running: true }),
      cancel: async (id) => {
        cancelled.push(id);
      },
      journal: () => {},
    });
    expect(cancelled.sort()).toEqual(["missing", "offline", "removed", "stale"]);
  } finally {
    await close();
  }
}, 60000);

test("replaying a result and receiving a late result do not move the current head's clock", async () => {
  const { db, close } = await tempStore();
  try {
    const clock = new FakeClock(NOW);
    for (const id of ["review", "runner"]) {
      await verify(db, id, clock.now());
      const result = async (attempt: number) => {
        if (id === "review")
          return step(db, id, clock.now(), { state: "failed", attempt, finishedAt: clock.now() });
        await db.transaction((q) =>
          applyRunnerCloseoutStepSteps(
            q,
            id,
            "head",
            {
              id: "independent-review",
              kind: "command",
              command: "test",
              head: "head",
              state: "failed",
              type: "finished",
              attempt,
              durationMs: 100,
              exitCode: 1,
              timedOut: false,
            },
            clock.now(),
          ),
        );
      };
      const read = async () => (await getCloseoutProgress(db, id, "head"))?.steps[0];
      const time = async () => (await getWorkItem(db, id))?.checkpoint?.closeoutResultAt;
      await step(db, id, clock.now());
      clock.advance(minute);
      const first = clock.now();
      await result(1);
      clock.advance(minute);
      await result(1);
      expect((await read())?.finishedAt).toBe(first);
      await step(db, id, clock.now(), { attempt: 2 });
      clock.advance(minute);
      await result(1);
      expect(await read()).toMatchObject({ state: "running", attempt: 2, finishedAt: null });
      expect(await time()).toBe(first);
      await result(2);
      const second = clock.now();
      clock.advance(minute);
      const checkpoint = {
        phase: "verifying" as const,
        baseSha: "base",
        wipCommit: "head",
        closeoutResultAt: clock.now(),
      };
      await saveCheckpoint(db, id, checkpoint);
      expect(await time()).toBe(second);
      await saveCheckpoint(db, id, { ...checkpoint, wipCommit: "other" });
      expect(await time()).toBeUndefined();
    }
  } finally {
    await close();
  }
}, 60000);
