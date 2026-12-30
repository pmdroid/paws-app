import { fixtureRepositoryConfig } from "./fixture-agents";
import { expect, test } from "bun:test";
import { useMemorySettings } from "../src/config";
import { FakeClock, ordinal, queueLine } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  applyWorkItemEvent,
  bindLinearSessionTask,
  enqueueJob,
  ensureLinearSession,
  getQueuePosition,
  getWorkItem,
  insertQueuedItem,
  listOutbox,
  listQueuePositions,
  listWaitsSteps,
  openQuestionRowSteps,
  holdForRunnerSetup,
  releaseRunnerSetupHoldSteps,
  putWorkspaceUser,
  saveItemHolds,
  saveQueuePositions,
  syncSteps,
  syncWorkspaceMember,
  type Db,
} from "../src/db";
import type { SessionUpdate } from "../src/core";
import { noteQueued, noteWaits, type WaitNoteState } from "../src/loop/wait-notes";
import { dispatch } from "../src/scheduler";
import { sweepLiveness } from "../src/liveness";
import { answerPg } from "./questions";
import { Orchestrator, questionEffects } from "../src/loop";
import { createLiveStatusProvider } from "../src/dashboard";
import { eq } from "drizzle-orm";
import { describePglite, insertWorkItem, seed } from "./pglite-fixtures";
import { tempHome } from "./helpers";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

async function queueQuestion(db: Db, itemId: string, now: number) {
  await sweepLiveness(db, now, { pickup: ["queued"] });
  const item = (await getWorkItem(db, itemId))!;
  expect(item.state).toBe("queued");
  return db.run((q) => openQuestionRowSteps(q, item.sessionId));
}

test.each(["no-runner", "sign-in-expired"] as const)(
  "setup %s asks once and clears on release",
  async (reason) => {
    const { db, close } = await tempStore();
    try {
      await insertQueuedItem(db, { id: "waiting", now: NOW });
      await holdForRunnerSetup(db, {
        itemId: "waiting",
        ownerUserId: null,
        reason,
        agent: "claude",
        now: NOW + 100,
      });
      const pass = (now: number) => dispatch(db, { admission: workspaceAdmission(db), now });
      await pass(NOW + 200);
      const [wait] = await db.run((q) => listWaitsSteps(q, ["waiting"]));
      expect(wait?.reason).toBe(reason === "no-runner" ? "runner_setup" : "sign_in");
      expect(wait?.detail).not.toHaveProperty("agent");
      expect(await queueQuestion(db, "waiting", NOW + DAY - 1)).toBeNull();
      const ask = await queueQuestion(db, "waiting", NOW + DAY);
      expect(ask?.body).toMatch(/runner|sign in/i);
      await pass(NOW + DAY + 1);
      expect((await queueQuestion(db, "waiting", NOW + DAY + 1))?.id).toBe(ask!.id);
      await db.transaction((q) => releaseRunnerSetupHoldSteps(q, "waiting", NOW + DAY + 2));
      expect(await pass(NOW + DAY + 3)).toEqual(["waiting"]);
      expect(await queueQuestion(db, "waiting", NOW + DAY + 4)).toBeNull();
    } finally {
      await close();
    }
  },
);

test("the issue VM deadline names the provider wait and starting clears the question", async () => {
  const { db, close } = await tempStore();
  try {
    await insertQueuedItem(db, { id: "waiting", now: NOW });
    const line = "Waiting for its issue VM runner to come online";
    const admission = workspaceAdmission(db);
    await dispatch(db, {
      now: NOW + 100,
      admission,
      issueVm: () => syncSteps(() => ({ wait: line })),
    });
    expect(await queueQuestion(db, "waiting", NOW + DAY - 1)).toBeNull();
    expect((await queueQuestion(db, "waiting", NOW + DAY))?.body).toContain(line);
    expect(await dispatch(db, { admission, now: NOW + DAY + 1 })).toEqual(["waiting"]);
    expect(await queueQuestion(db, "waiting", NOW + DAY + 2)).toBeNull();
  } finally {
    await close();
  }
});

function renameItem(db: Db, id: string, linearIdentifier: string): Promise<void> {
  return seed(db, (q) =>
    q.orm.update(q.t.workItem).set({ linearIdentifier }).where(eq(q.t.workItem.id, id)),
  );
}

async function oneBusyRunnerSlot(db: Db): Promise<void> {
  const userId = await putWorkspaceUser(db, {
    id: "runner-owner",
    linearUserId: "runner-owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  await seed(db, (q) =>
    q.orm.insert(q.t.workspace).values({
      id: "runner-ws",
      linearOrganizationId: "runner-org",
      name: "Runners",
      createdAt: 0,
    }),
  );
  await syncWorkspaceMember(db, {
    workspaceId: "runner-ws",
    userId,
    role: "admin",
    active: true,
    teamIds: [],
    now: 0,
  });
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.runner).values({
        id: "runner",
        workspaceId: "runner-ws",
        ownerUserId: userId,
        name: "runner",
        status: "active",
        createdAt: 0,
        lastSeenAt: 100 * DAY,
      }),
    (q) => q.orm.insert(q.t.runnerCapacity).values({ runnerId: "runner", capacity: 1 }),
  );
  await insertQueuedItem(db, { id: "busy", now: -1, sessionKey: "busy-session" });
}

test("a queued VM has a session wait without a slot position and the timeout uses its last hold", async () => {
  const { db, close } = await tempStore();
  const clock = new FakeClock(1_000);
  const state: WaitNoteState = {
    store: db,
    now: () => clock.now(),
    waitFaces: () => new Map(),
    jobCurrentSteps: () => syncSteps(() => true),
    askMissingModelSteps: () => syncSteps(() => false),
    fixAttemptLimitSteps: () => syncSteps(() => 3),
  };
  try {
    const item = await insertQueuedItem(db, {
      id: "waiting",
      now: clock.now(),
      sessionKey: "session",
    });
    await renameItem(db, item.id, "PAS-1");
    await ensureLinearSession(db, {
      sessionId: "session",
      issueId: item.linearIssueId,
      now: clock.now(),
    });
    await bindLinearSessionTask(db, "session", item.delegationId);
    const starting = "Waiting for its issue VM to start.";
    await dispatch(db, {
      now: clock.now(),
      admission: workspaceAdmission(db),
      issueVm: () => syncSteps(() => ({ wait: starting })),
      onWaits: (waits) => noteWaits(state, waits),
    });
    const latest = async (op: string) =>
      (await listOutbox(db, "session")).findLast((row) => row.op === op)?.payload as SessionUpdate;
    expect(await getQueuePosition(db, item.id)).toBeNull();
    const [vmWait] = await db.run((q) => listWaitsSteps(q, [item.id]));
    expect(vmWait).toMatchObject({
      reason: "issue_vm",
      line: starting,
      deadlineAt: clock.now() + DAY,
    });
    expect((await latest("linear.session.summary"))?.summary).toBe("PAS-1: " + starting);

    const reason = "Its issue VM goldbox can't take it: agent not signed in";
    await saveQueuePositions(db, [item.id], { busy: 1, total: 1 }, clock.now());
    const hold = (line: string) =>
      saveItemHolds(db, [{ itemId: item.id, reason: "slot", blockers: [line] }], clock.now());
    await hold(reason);
    await noteQueued(state, [item.id]);
    const bodies = async (kind: string) =>
      (await listOutbox(db))
        .map((row) => row.payload as { kind?: string; body?: string })
        .filter((payload) => payload.kind === kind)
        .map((payload) => payload.body);
    expect(await bodies("thought")).toContain(
      "Queued. " + reason + ". Paws starts PAS-1 once a runner can take it.",
    );
    await noteWaits(state, [
      {
        kind: "runner",
        itemId: item.id,
        identifier: "PAS-1",
        sessionId: "session",
        version: item.version,
        position: 1,
        noRunner: reason,
        restart: "conflict",
      },
    ]);
    const restart = (await latest("linear.session.summary")).summary;
    expect(restart).toContain("resolve a merge conflict");
    expect(restart).toContain(reason);
    await hold(starting);
    clock.advance(DAY);
    await noteQueued(state, [item.id]);
    expect(await bodies("error")).toEqual([]);
    expect((await queueQuestion(db, item.id, clock.now()))?.body).toContain(starting);
  } finally {
    await close();
  }
});

test.each([true, false])(
  "the owner cap explains the queue, summary and timeout (shared slots %s)",
  async (shared) => {
    const { db, close } = await tempStore();
    const clock = new FakeClock(NOW);
    const paws = new Orchestrator({
      readRepositoryConfig: fixtureRepositoryConfig,
      store: db,
      admission: workspaceAdmission(db),
      jobs: new JobLoop(db, clock),
      outbox: new OutboxDispatcher(db, clock),
      clock,
      pawsRoot: tempHome(),
      scheduling: async () => ({ ownerCap: 1 }),
    });
    try {
      const { pair, queue } = await workspaceWithRunners(db);
      if (shared) await pair("box", 2, null, "none");
      await queue("busy");
      await applyWorkItemEvent(db, "busy", "dispatched", { now: NOW });
      await queue("waiting");
      await paws.reconcileExecution();
      expect(Boolean(await getQueuePosition(db, "waiting"))).toBe(shared);
      const updates = async () =>
        (await listOutbox(db, "session-waiting")).map(
          ({ payload }) => payload as SessionUpdate & { kind?: string; body?: string },
        );
      const current = await updates();
      const reason = "Waiting for its owner to finish another task";
      expect(current.find((row) => row.kind === "thought")?.body).toContain(reason);
      expect(current.find((row) => row.summary)?.summary).toContain(reason);
      expect(JSON.stringify(current)).not.toMatch(/in line|slot|items? ahead/);
      clock.advance(DAY - 1);
      expect(await queueQuestion(db, "waiting", clock.now())).toBeNull();
      clock.advance(1);
      await paws.reconcileExecution();
      const asked = await queueQuestion(db, "waiting", clock.now());
      expect(asked?.body).toMatch(/owner/);
      await applyWorkItemEvent(db, "busy", "cancel", { now: clock.now() });
      await paws.reconcileExecution();
      expect(await queueQuestion(db, "waiting", clock.now())).toBeNull();
      expect(await db.run((q) => listWaitsSteps(q, ["waiting"]))).toEqual([]);
    } finally {
      await paws.shutdown();
      await close();
    }
  },
);

test("a ready item waiting for a runner slot is queued once in Linear and asks after a day", async () => {
  const { db, close: closeDb } = await tempStore();
  const clock = new FakeClock(1_000);
  const orchestrator = new Orchestrator({
    readRepositoryConfig: fixtureRepositoryConfig,
    store: db,
    admission: workspaceAdmission(db),
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    clock,
    pawsRoot: tempHome(),
    scheduling: async () => ({}),
  });
  try {
    await oneBusyRunnerSlot(db);
    const item = await insertQueuedItem(db, { id: "waiting", now: 1_000, sessionKey: "session" });
    await ensureLinearSession(db, {
      sessionId: "session",
      issueId: item.linearIssueId,
      now: 1_000,
    });
    await bindLinearSessionTask(db, "session", item.delegationId);
    const bodies = async (kind: string) =>
      (await listOutbox(db))
        .map((row) => row.payload as { kind?: string; body?: string })
        .filter((payload) => payload.kind === kind)
        .map((payload) => payload.body ?? "");

    await orchestrator.reconcileExecution();
    await orchestrator.reconcileExecution();
    expect((await bodies("thought")).filter((body) => body.startsWith("Queued"))).toHaveLength(1);

    clock.advance(DAY - 1_000);
    await orchestrator.reconcileExecution();
    expect((await getWorkItem(db, "waiting"))?.state).toBe("queued");

    clock.advance(2_000);
    await orchestrator.reconcileExecution();
    const question = await queueQuestion(db, "waiting", clock.now());
    expect(question?.body).toMatch(/slot|runner/);
    expect(await bodies("error")).toEqual([]);
    const answer = (body: string) =>
      answerPg(
        db,
        {
          sessionId: item.sessionId,
          body,
          deliveryId: body,
          answeredBy: "owner",
          now: clock.now(),
        },
        questionEffects(db, { now: clock.now() }),
      );
    expect((await answer("Keep waiting")).status).toBe("answered");
    clock.advance(DAY - 1);
    await orchestrator.reconcileExecution();
    expect(await queueQuestion(db, "waiting", clock.now())).toBeNull();
    clock.advance(1);
    expect((await queueQuestion(db, "waiting", clock.now()))?.id).not.toBe(question!.id);
    expect((await answer("Stop")).status).toBe("answered");
    expect((await getWorkItem(db, "waiting"))?.state).toBe("cancelled");
  } finally {
    await orchestrator.shutdown();
    await closeDb();
  }
});

test("the queued thought shows the place in line, and the start timeout comes from settings", async () => {
  const { db, close: closeDb } = await tempStore();
  const clock = new FakeClock(1_000);
  const pawsRoot = tempHome();
  useMemorySettings(pawsRoot, "[queue]\nstart_timeout_hours = 2\n");
  const orchestrator = new Orchestrator({
    readRepositoryConfig: fixtureRepositoryConfig,
    store: db,
    admission: workspaceAdmission(db),
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    clock,
    pawsRoot,
    scheduling: async () => ({}),
  });
  try {
    await oneBusyRunnerSlot(db);
    await insertQueuedItem(db, { id: "ahead", now: 0 });
    const item = await insertQueuedItem(db, { id: "waiting", now: 1_000, sessionKey: "session" });
    await renameItem(db, "waiting", "PAS-1");
    await ensureLinearSession(db, {
      sessionId: "session",
      issueId: item.linearIssueId,
      now: 1_000,
    });
    await bindLinearSessionTask(db, "session", item.delegationId);
    const bodies = async (kind: string) =>
      (await listOutbox(db))
        .map((row) => row.payload as { kind?: string; body?: string })
        .filter((payload) => payload.kind === kind)
        .map((payload) => payload.body ?? "");

    await orchestrator.reconcileExecution();
    expect(await bodies("thought")).toContain(
      "Queued, 2nd in line. 1 of 1 runner slot is busy. Paws starts PAS-1 when a slot frees.",
    );

    clock.advance(2 * HOUR - 1_000);
    await orchestrator.reconcileExecution();
    expect((await getWorkItem(db, "waiting"))?.state).toBe("queued");

    clock.advance(2_000);
    await orchestrator.reconcileExecution();
    expect((await queueQuestion(db, "waiting", clock.now()))?.body).toMatch(/slot|runner/);
    expect(await bodies("error")).toEqual([]);
  } finally {
    await orchestrator.shutdown();
    await closeDb();
  }
});

test("queue lines use ordinals and singular slots", () => {
  expect(queueLine({ position: 1, busySlots: 1, totalSlots: 1 })).toBe(
    "Queued, 1st in line. 1 of 1 runner slot is busy.",
  );
  expect([2, 3, 4, 11, 12, 13, 21, 22, 23, 101, 111].map((position) => ordinal(position))).toEqual([
    "2nd",
    "3rd",
    "4th",
    "11th",
    "12th",
    "13th",
    "21st",
    "22nd",
    "23rd",
    "101st",
    "111th",
  ]);
});

test("the status API shows a queued item's place in line until it starts", async () => {
  const { db, close: closeDb } = await tempStore();
  try {
    await insertQueuedItem(db, { id: "ahead", now: 0 });
    await insertQueuedItem(db, { id: "waiting", now: 1 });
    await saveQueuePositions(db, ["ahead", "waiting"], { busy: 4, total: 4 }, 2);
    const queueOf = async (id: string) =>
      (await createLiveStatusProvider(db).issues()).issues.find((item) => item.id === id)?.queue;
    expect(await queueOf("waiting")).toEqual({ position: 2, busySlots: 4, totalSlots: 4 });
    await applyWorkItemEvent(db, "ahead", "dispatched");
    await saveQueuePositions(db, ["waiting"], { busy: 4, total: 4 }, 3);
    expect(await queueOf("ahead")).toBeUndefined();
    expect(await queueOf("waiting")).toEqual({ position: 1, busySlots: 4, totalSlots: 4 });
    await saveQueuePositions(db, ["waiting"], { busy: 4, total: 4 }, 4, new Map([["waiting", 3]]));
    expect(await queueOf("waiting")).toEqual({
      position: 1,
      busySlots: 4,
      totalSlots: 4,
      ownerCap: 3,
    });
  } finally {
    await closeDb();
  }
});

test("a runner-queued item names its place in the title and plan, and a restart names its reason", async () => {
  const { db, close: closeDb } = await tempStore();
  const clock = new FakeClock(1_000);
  const orchestrator = new Orchestrator({
    readRepositoryConfig: fixtureRepositoryConfig,
    store: db,
    admission: workspaceAdmission(db),
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    clock,
    pawsRoot: tempHome(),
    scheduling: async () => ({}),
  });
  try {
    await oneBusyRunnerSlot(db);
    await insertQueuedItem(db, { id: "ahead", now: 0, sessionKey: "ahead-session" });
    const item = await insertQueuedItem(db, { id: "waiting", now: 1_000, sessionKey: "session" });
    await renameItem(db, "waiting", "PAS-1");
    await ensureLinearSession(db, {
      sessionId: "session",
      issueId: item.linearIssueId,
      now: 1_000,
    });
    await bindLinearSessionTask(db, "session", item.delegationId);
    const latest = async (op: string) =>
      (await listOutbox(db, "session")).findLast((row) => row.op === op)?.payload as SessionUpdate;

    await orchestrator.reconcileExecution();
    expect((await latest("linear.session.summary")).summary).toBe(
      "PAS-1: 2nd in line for a runner",
    );
    expect((await latest("linear.session.plan")).plan?.[0]).toEqual({
      content: "Wait for a runner",
      status: "inProgress",
    });

    const version = (await getWorkItem(db, "waiting"))!.version;
    await seed(db, (q) =>
      q.orm.insert(q.t.workItemEvent).values({
        itemId: "waiting",
        version,
        at: 0,
        fromState: "verifying",
        toState: "queued",
        event: "restart",
        kind: "restart",
        reason: "findings",
      }),
    );
    await enqueueJob(db, {
      queue: "run.resume",
      payload: { itemId: "waiting", reason: "findings", fixRoundsAfter: 0 },
      runAt: 0,
      maxAttempts: 3,
      now: 0,
    });
    await orchestrator.reconcileExecution();
    expect((await latest("linear.session.summary")).summary).toBe(
      "PAS-1: waiting for a runner to fix Closeout findings (1 of 3)",
    );
    const plan = (await latest("linear.session.plan")).plan ?? [];
    expect(
      plan.find((step) => step.status === "inProgress" && step.content.startsWith("Fix")),
    ).toEqual({
      content: "Fix Closeout findings (1 of 3)",
      status: "inProgress",
    });
    expect(plan.filter((step) => step.content === "Wait for a runner")).toEqual([
      { content: "Wait for a runner", status: "completed" },
    ]);
  } finally {
    await orchestrator.shutdown();
    await closeDb();
  }
});

test("paused and recovering items get a waiting title and no ephemeral", async () => {
  const { db, close: closeDb } = await tempStore();
  const clock = new FakeClock(1_000);
  const orchestrator = new Orchestrator({
    readRepositoryConfig: fixtureRepositoryConfig,
    store: db,
    admission: workspaceAdmission(db),
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    clock,
    pawsRoot: tempHome(),
    scheduling: async () => ({}),
  });
  try {
    const item = await insertQueuedItem(db, { id: "paused", now: 1_000, sessionKey: "session" });
    await renameItem(db, "paused", "PAS-2");
    await ensureLinearSession(db, {
      sessionId: "session",
      issueId: item.linearIssueId,
      now: 1_000,
    });
    await bindLinearSessionTask(db, "session", item.delegationId);
    await applyWorkItemEvent(db, "paused", "dispatched");
    await applyWorkItemEvent(db, "paused", "pause");
    await putWorkspaceUser(db, {
      id: "pascal",
      linearUserId: "pascal",
      name: "Pascal",
      email: "pascal@example.invalid",
    });
    await seed(db, (q) =>
      q.orm.insert(q.t.workspaceAccessAudit).values({
        workspaceId: null,
        userId: "pascal",
        action: "execution.pause",
        subject: "paused",
        createdAt: 0,
      }),
    );
    const summary = async () =>
      (
        (await listOutbox(db, "session")).findLast((row) => row.op === "linear.session.summary")
          ?.payload as SessionUpdate | undefined
      )?.summary;
    await orchestrator.reconcileExecution();
    expect(await summary()).toBe("PAS-2: paused by Pascal");
    clock.advance(60 * 60_000);
    await orchestrator.reconcileExecution();
    expect((await listOutbox(db, "session")).filter((row) => row.op === "activity")).toEqual([]);

    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ state: "recovering" }).where(eq(q.t.workItem.id, "paused")),
    );
    clock.advance(5 * 60_000);
    await orchestrator.reconcileExecution();
    expect(await summary()).toBe("PAS-2: recovering an interrupted turn");
  } finally {
    await orchestrator.shutdown();
    await closeDb();
  }
});

describePglite((open) => {
  test("changing reasons cannot postpone a queued deadline, but a known end counts first", async () => {
    const { db, close } = await open();
    try {
      await insertWorkItem(db, "a", NOW);
      const wait = async (reason: "blocked" | "slot" | "cap", now: number, until?: number) => {
        await saveItemHolds(
          db,
          [
            {
              itemId: "a",
              reason,
              blockers: ["PAS-1"],
              ...(until ? { queueReason: "usage_limit", until } : {}),
            },
          ],
          now,
        );
        return (await db.run((q) => listWaitsSteps(q, ["a"])))[0]!;
      };
      expect((await wait("blocked", NOW)).deadlineAt).toBeNull();
      expect((await wait("slot", NOW + 100)).deadlineAt).toBe(NOW + DAY);
      expect((await wait("cap", NOW + DAY - 1)).deadlineAt).toBe(NOW + DAY);
      expect(await queueQuestion(db, "a", NOW + DAY - 1)).toBeNull();
      expect((await queueQuestion(db, "a", NOW + DAY))?.body).toContain("owner");
      expect((await wait("slot", NOW + DAY + 1, NOW + 2 * DAY)).deadlineAt).toBe(NOW + 3 * DAY);
      expect(await queueQuestion(db, "a", NOW + 3 * DAY - 1)).toBeNull();
      expect(await queueQuestion(db, "a", NOW + 3 * DAY)).not.toBeNull();
    } finally {
      await close();
    }
  });

  test("the waiting line is replaced on every save and empties without slots", async () => {
    const { db, close } = await open();
    try {
      for (const id of ["a", "b", "c"]) await insertWorkItem(db, id);
      await saveQueuePositions(db, ["a", "b", "c"], { busy: 2, total: 2 }, 1, new Map([["c", 3]]));
      expect(await listQueuePositions(db)).toEqual([
        { itemId: "a", position: 1, busySlots: 2, totalSlots: 2, ownerCap: null, waitingFor: null },
        { itemId: "b", position: 2, busySlots: 2, totalSlots: 2, ownerCap: null, waitingFor: null },
        { itemId: "c", position: 3, busySlots: 2, totalSlots: 2, ownerCap: 3, waitingFor: null },
      ]);
      await saveQueuePositions(db, ["c", "b"], { busy: 1, total: 2 }, 2);
      expect(await getQueuePosition(db, "b")).toEqual({
        itemId: "b",
        position: 2,
        busySlots: 1,
        totalSlots: 2,
        ownerCap: null,
        waitingFor: null,
      });
      expect(await getQueuePosition(db, "a")).toBeNull();
      await saveQueuePositions(db, ["a"], null, 3);
      expect(await listQueuePositions(db)).toEqual([]);
    } finally {
      await close();
    }
  });
});
