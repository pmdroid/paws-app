import { fixtureRepositoryConfig } from "../fixture-agents";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { FakeClock, JOB_KIND, type WorkItemState } from "../../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  getWorkItem,
  insertRun,
  listJobs,
  saveRunResult,
  setCurrentRun,
  type Db,
} from "../../src/db";
import { itemReadiness } from "../../src/intake";
import { Orchestrator } from "../../src/loop";
import { createAdmission } from "../../src/scheduler";
import { confirmFakeMergePg } from "../fake-workspace";
import { tempStore } from "../pglite";
import { askedQuestions, postedTexts, startTestWork, testIssue } from "../start-work";

const pendingStarts = async (db: Db) =>
  (await listJobs(db)).filter((job) => job.queue === JOB_KIND.start && job.status === "pending");

export async function probeExecutionLifecycle(
  root: string,
  observe: (name: string, passed: boolean, observed: unknown) => void,
) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const clock = new FakeClock(1000);
  const store = await tempStore();
  const db = store.db;
  const create = (scheduling?: () => Promise<object>) =>
    new Orchestrator({
      readRepositoryConfig: fixtureRepositoryConfig,
      store: db,
      jobs: new JobLoop(db, clock),
      outbox: new OutboxDispatcher(db, clock),
      clock,
      pawsRoot: root,
      scheduling,
    });
  let orchestrator = create();
  const setState = (id: string, state: WorkItemState) =>
    db.run((q) => q.exec(q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, id))));
  try {
    const failed = await startTestWork(db, testIssue("FAIL-1"));
    await setState(failed.id, "failed");
    const waiting = await startTestWork(db, testIssue("WAIT-1", { blockedBy: ["outside"] }));
    await orchestrator.reconcileExecution();
    const quiet = async () => ({
      failed: (await getWorkItem(db, failed.id))?.state,
      waiting: (await getWorkItem(db, waiting.id))?.state,
      held: await itemReadiness(db, waiting.id, "start"),
      starts: (await pendingStarts(db)).length,
      questions: (await askedQuestions(db)).length,
      posts: (await postedTexts(db)).filter(({ kind }) => kind === "elicitation").length,
    });
    const before = await quiet();
    clock.advance(10 * 60 * 1000);
    await orchestrator.reconcileExecution();
    const after = await quiet();
    observe(
      "work held by an open outside blocker does not start and asks nobody after ten minutes",
      after.waiting === "queued" &&
        after.held !== null &&
        after.starts === 0 &&
        after.questions === 0 &&
        after.posts === 0,
      { before, after },
    );
    observe("failed work stays failed until someone acts", after.failed === "failed", after);
    const blocker = await startTestWork(db, testIssue("HAND-1"));
    const dependent = await startTestWork(db, testIssue("HAND-2", { blockedBy: ["issue-HAND-1"] }));
    await setState(blocker.id, "merged");
    await confirmFakeMergePg(db, blocker.id);
    const run = await insertRun(db, {
      itemId: blocker.id,
      now: clock.now(),
      status: "ended",
      kind: "implement",
      agent: "codex",
      freshSession: true,
    });
    await saveRunResult(db, run.id, "Published the exact API schema.", clock.now());
    await setCurrentRun(db, blocker.id, run.id);
    assert.equal(
      await orchestrator.dependencyHandoff(dependent.id),
      "Completed dependencies:\nHAND-1: Published the exact API schema.",
    );
    await orchestrator.reconcileExecution();
    await orchestrator.reconcileExecution();
    const starts = (await pendingStarts(db)).map((job) => job.payload);
    observe(
      "dependency completion schedules once with the completed result",
      Bun.deepEquals(starts, [
        {
          itemId: dependent.id,
          handoff: "Completed dependencies:\nHAND-1: Published the exact API schema.",
        },
      ]),
      starts,
    );
    await db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.run)
          .set({ checkpoint: sql`'null'::jsonb` })
          .where(eq(q.t.run.id, run.id)),
      ),
    );
    observe(
      "a valid JSON null dependency checkpoint falls back to completion",
      (await orchestrator.dependencyHandoff(dependent.id)) ===
        "Completed dependencies:\nHAND-1: Completed.",
      await orchestrator.dependencyHandoff(dependent.id),
    );
    await orchestrator.shutdown();
    orchestrator = create(async () => ({}));
    const active = await startTestWork(db, testIssue("BUSY-1"));
    await setState(active.id, "running");
    const free = await startTestWork(db, testIssue("FREE-1"));
    await orchestrator.reconcileExecution();
    const admitted = (
      await db.run((q) =>
        q.all(q.orm.select({ itemId: q.t.schedulerAdmission.itemId }).from(q.t.schedulerAdmission)),
      )
    ).map((row) => row.itemId);
    observe(
      "configured scheduling runs despite unrelated active work",
      admitted.includes(free.id) && !admitted.includes(active.id),
      admitted,
    );
    await orchestrator.shutdown();
    const guardStore = await tempStore();
    const guardDb = guardStore.db;
    const guardJobs = new JobLoop(guardDb, clock);
    let allowed = true;
    const guard = new Orchestrator({
      readRepositoryConfig: fixtureRepositoryConfig,
      store: guardDb,
      jobs: guardJobs,
      outbox: new OutboxDispatcher(guardDb, clock),
      clock,
      pawsRoot: join(root, "admission"),
      admission: createAdmission({ db: guardDb, authority: () => allowed }),
    });
    try {
      const guarded = await startTestWork(guardDb, testIssue("G-1"));
      await guard.reconcileExecution();
      const armed = (await pendingStarts(guardDb)).length;
      allowed = false;
      await guard.reconcileExecution();
      await guardJobs.tick();
      await guard.reconcileExecution();
      const held = (await pendingStarts(guardDb)).length;
      allowed = true;
      await guard.reconcileExecution();
      await guard.reconcileExecution();
      const resumed = (await pendingStarts(guardDb)).length;
      observe(
        "a skipped start can be admitted once after reconciliation clears",
        held === 0 && resumed === 1 && (await getWorkItem(guardDb, guarded.id))?.state === "queued",
        { armed, held, resumed },
      );
    } finally {
      await guard.shutdown();
      await guardStore.close();
    }
  } finally {
    await orchestrator.shutdown();
    await store.close();
  }
}

if (import.meta.main) {
  const root = process.argv[2];
  if (!root) throw new Error("Provide a disposable proof directory");
  const observations: unknown[] = [];
  await probeExecutionLifecycle(root, (name, passed, observed) => {
    observations.push({ name, passed, observed });
    writeFileSync(join(root, "observations.json"), JSON.stringify(observations, null, 2));
    assert(passed, name);
  });
  console.log(JSON.stringify({ root, observations: observations.length }));
}
