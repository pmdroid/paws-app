import { recordWaitSteps, startUsagePause } from "../db";
import { afterEach, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { tempStore } from "../../test/pglite";
import { seed } from "../../test/pglite-fixtures";
import { openQuestionPg } from "../../test/questions";
import { NOW, REPOSITORY, workspaceWithRunners } from "../../test/runner-slot-fixture";
import { JOB_KIND, WORK_ITEM_STATES, type WorkItemState } from "../core";
import {
  applyWorkItemEvent,
  beginImplementRun,
  checkHoldKey,
  enqueueJob,
  getWorkItem,
  holdForRunnerSetup,
  recordPolicyOutageSteps,
  saveItemHolds,
} from "../db";
import { RUNNER_LEASE_GRACE_MS } from "../runner-protocol";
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
  const read = (now = NOW, options?: Parameters<typeof itemDriversSteps>[2]) =>
    db.transaction(function* (q) {
      yield* q.exec(q.orm.execute(sql`SET TRANSACTION READ ONLY`));
      return yield* itemDriversSteps(q, now, options);
    });
  const add = async (id: string, state: WorkItemState = "queued", createdAt = NOW) => {
    await queue(id);
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ state, createdAt }).where(eq(q.t.workItem.id, id)),
    );
  };
  const startRunner = async (itemId: string) => {
    const { run } = await beginImplementRun(db, itemId, NOW);
    const runnerId = await pair("box");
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
  };
  return { db, add, startRunner, userId, workspaceId, read };
}

test("each unfinished item appears once, with undriven items first and oldest first in each group", async () => {
  const { db, add, read, workspaceId, startRunner } = await fixture();
  for (const [index, state] of WORK_ITEM_STATES.entries())
    await add(state, state === "running" ? "queued" : state, NOW - index);
  await startRunner("running");
  await enqueueJob(db, { queue: JOB_KIND.merge, payload: { itemId: "merge_queue" }, now: NOW });
  await openQuestionPg(db, {
    itemId: "awaiting_input",
    sessionId: (await getWorkItem(db, "awaiting_input"))!.sessionId,
    body: "Continue?",
    now: NOW,
  });
  await seed(db, (q) =>
    q.orm.insert(q.t.workItemEvent).values([
      {
        itemId: "verifying",
        version: 1,
        fromState: "running",
        toState: "verifying",
        event: "turn_ended",
        at: NOW - 1,
      },
      {
        itemId: "verifying",
        version: 2,
        fromState: "verifying",
        toState: "verifying",
        event: "progress",
        at: NOW,
      },
    ]),
  );
  await saveItemHolds(
    db,
    [{ itemId: "queued", reason: "slot", blockers: ["Waiting for a free runner"] }],
    NOW,
  );
  const report = await read(NOW, { workspaceId });
  expect(report.counts).toEqual({ job: 1, runner: 1, question: 1, wait: 1, person: 3, none: 2 });
  const drivers = {
    planning: "person",
    proposed: "person",
    paused: "person",
    queued: "wait",
    running: "runner",
    verifying: "none",
    recovering: "none",
    awaiting_input: "question",
    merge_queue: "job",
  } as const;
  expect(report.items.map((row) => row.itemId).sort()).toEqual(Object.keys(drivers).sort());
  expect(Object.fromEntries(report.items.map((row) => [row.itemId, row.driver]))).toEqual(drivers);
  expect(report.items.slice(0, 2).every((row) => row.driver === "none")).toBe(true);
  for (const rows of [report.items.slice(0, 2), report.items.slice(2)]) {
    const times = rows.map((row) => row.since);
    expect(times).toEqual(times.toSorted((a, b) => a - b));
  }
  expect(report.items.find((row) => row.itemId === "verifying")).toMatchObject({
    key: "verifying",
    state: "verifying",
    stateSince: NOW - 1,
    stateAgeMs: 1,
    lastProgressAt: NOW,
    jobId: null,
    jobKind: null,
  });
  expect(await read(NOW, { workspaceId: "foreign" })).toEqual({
    counts: { job: 0, runner: 0, question: 0, wait: 0, person: 0, none: 0 },
    items: [],
  });
});

test("a job outranks a live runner until expiry, and the awake VM alone cannot drive the item", async () => {
  const { db, add, startRunner, read } = await fixture();
  const itemId = "active";
  await add(itemId);
  await startRunner(itemId);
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
  const leaseExpiry = NOW + 20 + RUNNER_LEASE_GRACE_MS;
  expect((await read(leaseExpiry - 1)).items).toMatchObject([{ driver: "runner" }]);
  expect((await read(leaseExpiry)).items).toMatchObject([
    { state: "running", driver: "none", waitReason: null },
  ]);
});

test("a failed tracker post leaves the open question ahead of a wait", async () => {
  const { db, add, read } = await fixture();
  const itemId = "ask";
  await add(itemId);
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
    { driver: "question", since: NOW + 1, waitReason: "blocked", questionDeliveryFailed: true },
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
  const repo = async (options?: Parameters<typeof itemDriversSteps>[2]) =>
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

test("pending jobs keep their kind, id and the wait that parked them", async () => {
  const { db, add, read } = await fixture();
  await seed(db, (q) =>
    q.orm
      .insert(q.t.closeoutCheckHold)
      .values({ repository: REPOSITORY, checkId: "lint", line: "Broken on main" }),
  );
  const parked = [
    [
      "queued",
      JOB_KIND.start,
      "capacity",
      { capacityWait: { since: NOW, attempt: 1, runnerIds: ["box"] } },
    ],
    ["verifying", JOB_KIND.reverify, "check_hold", { checkHold: checkHoldKey(REPOSITORY, "lint") }],
    ["merge_queue", JOB_KIND.merge, "review", {}],
  ] as const;
  for (const [state, queue, reason, wait] of parked) {
    await add(state, state);
    if (reason === "review")
      await db.transaction((q) =>
        recordWaitSteps(q, { itemId: state, reason, line: "Waiting for review" }, NOW),
      );
    const jobId = await enqueueJob(db, {
      queue,
      now: NOW,
      runAt: NOW + 60_000,
      payload: { itemId: state, ...wait },
    });
    const row = (await read()).items.find((item) => item.itemId === state);
    expect(row).toMatchObject({ driver: "job", jobId, jobKind: queue, waitReason: reason });
  }
});

test("a queued item waits for startup while a running item waits for quota", async () => {
  const { db, add, read } = await fixture();
  await add("start");
  await add("quota");
  const { run } = await beginImplementRun(db, "quota", NOW);
  await seed(db, (q) =>
    q.orm.insert(q.t.startupPause).values({
      repository: REPOSITORY,
      line: "Startup failed",
      since: NOW + 1,
      probeAt: NOW + 100,
    }),
  );
  await startUsagePause(db, {
    runnerId: null,
    resetsAt: null,
    itemId: "quota",
    runId: run.id,
    agent: "claude",
    pausedAt: NOW + 2,
    resumeAt: NOW + 100,
  });
  expect((await read(NOW + 99)).items).toMatchObject([
    { itemId: "start", driver: "wait", waitReason: "startup_pause", since: NOW + 1 },
    { itemId: "quota", driver: "wait", waitReason: "usage_pause", since: NOW + 2 },
  ]);
});

test("queued work shows its scheduler hold or the setup phase of an incoming VM", async () => {
  const { db, add, workspaceId, userId, read } = await fixture();
  const reasons = ["blocked", "project", "cap", "slot", "workspace", "overlap"] as const;
  for (const reason of reasons) await add(reason);
  await saveItemHolds(
    db,
    reasons.map((reason) => ({ itemId: reason, reason, blockers: ["project"] })),
    NOW,
  );
  await add("vm");
  await seed(db, (q) =>
    q.orm.insert(q.t.issueVm).values({
      id: "incoming",
      itemId: "vm",
      workspaceId,
      memberUserId: userId,
      provider: "host",
      state: "creating",
      createdAt: NOW,
      stateAt: NOW,
    }),
  );
  const report = await read();
  expect(report.counts.wait).toBe(reasons.length + 1);
  for (const reason of reasons)
    expect(report.items.find((item) => item.itemId === reason)?.waitReason).toBe(reason);
  expect(report.items.find((item) => item.itemId === "vm")).toMatchObject({
    waitReason: "issue_vm",
    waitText: "Requesting its issue VM",
  });
  await saveItemHolds(
    db,
    [
      {
        itemId: "vm",
        reason: "slot",
        queueReason: "issue_vm",
        blockers: ["Waiting for its issue VM runner to activate"],
      },
    ],
    NOW + 10,
  );
  expect((await read(NOW + 20)).items.find((row) => row.itemId === "vm")).toMatchObject({
    waitReason: "issue_vm",
    waitText: "Requesting its issue VM",
  });
});

test.each(["pending", "running"] as const)(
  "a stale %s reverify drives only the run it is still waiting for",
  async (status) => {
    const { db, add, read } = await fixture();
    for (const itemId of ["stale", "current"]) {
      await add(itemId);
      const { run } = await beginImplementRun(db, itemId, NOW);
      const job = await enqueueJob(db, {
        queue: JOB_KIND.reverify,
        now: NOW,
        payload: { itemId, verificationWaitRunId: itemId === "current" ? run.id : "previous" },
      });
      if (status === "running")
        await seed(db, (q) =>
          q.orm
            .update(q.t.job)
            .set({ status, lockedBy: "worker", lockedUntil: NOW + 60000 })
            .where(eq(q.t.job.id, job)),
        );
      await applyWorkItemEvent(db, itemId, "turn_ended");
    }
    expect((await read()).items).toMatchObject([
      { itemId: "stale", driver: "none" },
      { itemId: "current", driver: "job", jobKind: JOB_KIND.reverify },
    ]);
  },
);
