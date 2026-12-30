import { afterEach, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { tempStore } from "../../test/pglite";
import { seed } from "../../test/pglite-fixtures";
import { openQuestionPg } from "../../test/questions";
import { NOW, REPOSITORY, workspaceWithRunners } from "../../test/runner-slot-fixture";
import { JOB_KIND, WORK_ITEM_STATES } from "../core";
import {
  beginImplementRun,
  enqueueJob,
  getWorkItem,
  holdForRunnerSetup,
  recordPolicyOutageSteps,
  saveItemHolds,
} from "../db";
import { itemDriversSteps } from "./drivers";

const stores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of stores.splice(0)) await close();
});

async function fixture() {
  const { db, close } = await tempStore();
  stores.push(close);
  const { queue, pair, userId, workspace } = await workspaceWithRunners(db);
  const workspaceId = workspace.id;
  const read = (now = NOW, options = {}) =>
    db.transaction(function* (q) {
      yield* q.exec(q.orm.execute(sql`SET TRANSACTION READ ONLY`));
      return yield* itemDriversSteps(q, now, options);
    });
  const add = async (id: string, state = "queued", createdAt = NOW) => {
    await queue(id);
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ state, createdAt }).where(eq(q.t.workItem.id, id)),
    );
  };
  return { db, add, pair, userId, workspaceId, read };
}

test("each unfinished item appears once, with undriven items first and oldest first in each group", async () => {
  const { db, add, read, workspaceId } = await fixture();
  for (const [index, state] of WORK_ITEM_STATES.entries()) await add(state, state, NOW - index);
  await seed(db, (q) =>
    q.orm.insert(q.t.workItemEvent).values({
      itemId: "verifying",
      version: 1,
      fromState: "running",
      toState: "verifying",
      event: "turn_ended",
      at: NOW - 1,
    }),
  );
  await saveItemHolds(
    db,
    [{ itemId: "queued", reason: "slot", blockers: ["Waiting for a free runner"] }],
    NOW,
  );
  const report = await read(NOW, { workspaceId });
  expect(report.counts).toEqual({ job: 0, runner: 0, question: 0, wait: 1, person: 3, none: 5 });
  const drivers = {
    planning: "person",
    proposed: "person",
    paused: "person",
    queued: "wait",
    running: "none",
    verifying: "none",
    recovering: "none",
    awaiting_input: "none",
    merge_queue: "none",
  };
  expect(report.items.map((row) => row.itemId).sort()).toEqual(Object.keys(drivers).sort());
  expect(Object.fromEntries(report.items.map((row) => [row.itemId, row.driver]))).toEqual(drivers);
  expect(report.items.slice(0, 5).every((row) => row.driver === "none")).toBe(true);
  for (const rows of [report.items.slice(0, 5), report.items.slice(5)]) {
    const times = rows.map((row) => row.since);
    expect(times).toEqual(times.toSorted((a, b) => a - b));
  }
  expect(report.items.find((row) => row.itemId === "verifying")).toMatchObject({
    key: "verifying",
    state: "verifying",
    stateSince: NOW - 1,
    stateAgeMs: 1,
    jobId: null,
    jobKind: null,
  });
  expect(await read(NOW, { workspaceId: "foreign" })).toEqual({
    counts: { job: 0, runner: 0, question: 0, wait: 0, person: 0, none: 0 },
    items: [],
  });
});

test("a job outranks a live runner until expiry, and the awake VM alone cannot drive the item", async () => {
  const { db, add, pair, workspaceId, userId, read } = await fixture();
  const itemId = "active";
  await add(itemId);
  const { run } = await beginImplementRun(db, itemId, NOW);
  const runnerId = await pair("box", 1, [REPOSITORY]);
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.issueVm).values({
        id: "vm",
        itemId,
        workspaceId,
        memberUserId: userId,
        provider: "host",
        runnerId,
        state: "awake",
        createdAt: NOW,
        stateAt: NOW,
      }),
    (q) =>
      q.orm.insert(q.t.runnerWork).values({
        runId: run.id,
        runnerId,
        workspaceId,
        generation: 1,
        runnerFence: 1,
        commandId: "command",
        leaseUntil: NOW + 20,
      }),
  );
  const jobId = await enqueueJob(db, { queue: JOB_KIND.resume, payload: { itemId }, now: NOW });
  await seed(db, (q) =>
    q.orm
      .update(q.t.job)
      .set({ status: "running", attempts: 1, lockedBy: "worker", lockedUntil: NOW + 10 })
      .where(eq(q.t.job.id, jobId)),
  );
  expect((await read(NOW + 9)).items).toMatchObject([
    { driver: "job", jobId, jobKind: JOB_KIND.resume },
  ]);
  expect((await read(NOW + 10)).items).toMatchObject([{ driver: "runner", jobId: null }]);
  expect((await read(NOW + 20)).items).toMatchObject([
    { state: "running", driver: "none", waitReason: null },
  ]);
});

test("a failed tracker post leaves the open question ahead of a wait", async () => {
  const { db, add, read } = await fixture();
  const itemId = "ask";
  await add(itemId, "awaiting_input");
  await saveItemHolds(db, [{ itemId, reason: "blocked", blockers: ["one"] }], NOW);
  const { sessionId } = (await getWorkItem(db, itemId))!;
  const question = await openQuestionPg(db, { itemId, sessionId, body: "Continue?", now: NOW + 1 });
  await seed(db, (q) =>
    q.orm.insert(q.t.sessionMirrorEvent).values({
      eventId: `question:${question.id}:opened`,
      provider: "tracker",
      itemId,
      sessionId,
      issueExternalId: "external",
      issueKey: itemId,
      kind: "question_opened",
      payload: JSON.stringify({ questionId: question.id }),
      occurredAt: NOW + 1,
      attempts: 10,
      deliveredAt: NOW + 2,
      outcome: "failed",
      lastError: "Offline",
    }),
  );
  expect((await read(NOW + 3)).items).toMatchObject([
    { driver: "question", since: NOW + 1, questionDeliveryFailed: true },
  ]);
});

test("runner setup, a missing code host and a policy outage explain queued work", async () => {
  const { db, add, read } = await fixture();
  await add("held");
  await holdForRunnerSetup(db, {
    itemId: "held",
    ownerUserId: null,
    reason: "sign-in-expired",
    agent: "claude",
    provider: "acme",
    now: NOW + 1,
  });
  expect((await read(NOW + 2)).items).toMatchObject([
    { driver: "wait", waitReason: "runner_setup", waitText: "Save a new acme key", since: NOW + 1 },
  ]);
  await add("repo");
  const repo = async (options = {}) =>
    (await read(NOW + 4, options)).items.find((row) => row.itemId === "repo");
  expect(await repo({ codeHostMissing: true })).toMatchObject({
    driver: "wait",
    waitReason: "code_host_missing",
  });
  await db.transaction((q) =>
    recordPolicyOutageSteps(q, {
      repository: REPOSITORY,
      error: "policy read failed",
      reason: "unreadable",
      policyPath: ".agents/closeout.yaml",
      main: "",
      changedBy: null,
      now: NOW + 3,
    }),
  );
  expect(await repo()).toMatchObject({
    driver: "wait",
    waitReason: "policy_outage",
    since: NOW + 3,
  });
});

test("a parked pending job keeps its kind, id and capacity wait", async () => {
  const { db, add, read } = await fixture();
  const itemId = "parked";
  await add(itemId);
  const jobId = await enqueueJob(db, {
    queue: JOB_KIND.start,
    now: NOW,
    runAt: NOW + 60_000,
    payload: { itemId, capacityWait: { since: NOW, attempt: 1, runnerIds: ["box"] } },
  });
  expect((await read()).items).toMatchObject([
    { driver: "job", jobId, jobKind: JOB_KIND.start, waitReason: "capacity" },
  ]);
});
