import { fixtureRepositoryConfig } from "./fixture-agents";
import { expect, test } from "bun:test";
import { asc, eq, sql } from "drizzle-orm";
import { FakeClock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  applyWorkItemEvent,
  beginImplementRun,
  getWorkItem,
  claimSessionMessageSteps,
  finishSessionMessage,
  insertSessionMessageOnce,
  getSessionMessageByKey,
  releaseSessionMessageSteps,
  getWorkItemRepositorySteps,
  insertQueuedItem,
  itemFiledIssuesSteps,
  listJobs,
  listOutbox,
  listWorkItems,
  syncWorkspaceMember,
  workStartSteps,
  type Db,
} from "../src/db";
import { createExecutionControls } from "../src/execution-controls";
import { attachOrchestrator } from "../src/loop";
import {
  LINK_ASK_ANSWER_PATH,
  QUESTION_ANSWER_PATH,
  getQuestion,
  handleLinkAskAnswer,
  handleQuestionAnswer,
} from "../src/questions";
import {
  SESSION_MESSAGE_JOB,
  SESSION_MESSAGE_PATH,
  START_FRESH_NOT_FINISHED,
  handleSessionMessage,
  runQueuedSessionMessage,
  type ReadFreshIssue,
  type SendSessionMessage,
} from "../src/session-controls";
import { dismissWork, saveAndStartWork, saveWork, startWorkFromIssue } from "../src/work-start";
import { openLinkAskPg, openQuestionPg } from "./questions";
import { savedWithoutCode, seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { sessionTimeline } from "./session-timeline";
import { setState } from "./source-fresh-start";

const NOW = 1_700_000_000_000;
const PAT = { workspaceId: "ws", userId: "user-2" };

async function workspace(db: Db, admins: readonly string[] = []) {
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "ws", linearOrganizationId: "org", name: "Kyku", createdAt: NOW }),
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "user-1", linearUserId: "linear-1", name: "Sam", email: "sam@example.com" }),
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "user-2", linearUserId: "linear-2", name: "Pat", email: "pat@example.com" }),
  );
  for (const userId of ["user-1", "user-2"])
    await syncWorkspaceMember(db, {
      workspaceId: "ws",
      userId,
      role: admins.includes(userId) ? "admin" : "member",
      active: true,
      teamIds: [],
      now: NOW,
    });
}

async function runningPawsOnlyItem(db: Db, id: string) {
  await insertQueuedItem(db, { id, title: "Sort widgets" });
  await seed(db, (q) =>
    q.orm
      .update(q.t.workItem)
      .set({ linearIssueId: null, linearIdentifier: null, sessionKey: null })
      .where(eq(q.t.workItem.id, id)),
  );
  await beginImplementRun(db, id, NOW - 10);
  return (await getWorkItem(db, id))!;
}

function orchestratorFor(db: Db, followUps: { itemId: string; body: string }[] = []) {
  const clock = new FakeClock(NOW + 1_000);
  return attachOrchestrator({
    readRepositoryConfig: fixtureRepositoryConfig,
    store: db,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    pawsRoot: "/tmp/paws-session-controls",
    clock,
    remoteFollowUp: (itemId, body) => {
      followUps.push({ itemId, body });
      return true;
    },
  });
}

const message = (body: Record<string, unknown>) =>
  new Request(`https://paws.example${SESSION_MESSAGE_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const audit = (db: Db) =>
  db.run((q) =>
    q.all(
      q.orm
        .select({
          userId: q.t.workspaceAccessAudit.userId,
          action: q.t.workspaceAccessAudit.action,
          subject: q.t.workspaceAccessAudit.subject,
        })
        .from(q.t.workspaceAccessAudit)
        .orderBy(asc(q.t.workspaceAccessAudit.id)),
    ),
  );

test("a message from the session page reaches the running agent and names who sent it", async () => {
  const { db, close } = await tempStore();
  try {
    await workspace(db);
    const item = await runningPawsOnlyItem(db, "native-1");
    const followUps: { itemId: string; body: string }[] = [];
    const orchestrator = orchestratorFor(db, followUps);
    const response = await handleSessionMessage(
      message({ itemId: item.id, message: "  Use the blue palette.  ", requestId: "r1" }),
      {
        store: db,
        principal: PAT,
        sessionIds: [],
        send: (input) => orchestrator.sendFromPaws(input),
        now: () => NOW + 5,
      },
    );
    expect(response?.status).toBe(200);
    expect(followUps).toEqual([{ itemId: item.id, body: "Use the blue palette." }]);
    const body = await sessionTimeline(db, item.id);
    expect(body.activities.map((entry) => [entry.kind, entry.body])).toContainEqual([
      "action",
      "Pat sent a message: Use the blue palette.",
    ]);
    expect((await audit(db)).map((row) => row.action)).toContain("session.message");
    expect((await listOutbox(db)).filter((row) => row.target === "linear")).toEqual([]);
  } finally {
    await close();
  }
});

test("a message to idle work with no Linear session waits for a running agent", async () => {
  const { db, close } = await tempStore();
  try {
    await workspace(db);
    const item = await runningPawsOnlyItem(db, "native-2");
    await applyWorkItemEvent(db, item.id, "blocking_question");
    const followUps: { itemId: string; body: string }[] = [];
    const orchestrator = orchestratorFor(db, followUps);
    const options = {
      store: db,
      principal: PAT,
      sessionIds: [] as string[],
      send: ((input) => orchestrator.sendFromPaws(input)) as SendSessionMessage,
    };
    const idle = await handleSessionMessage(
      message({ itemId: item.id, message: "Any news?" }),
      options,
    );
    expect(idle?.status).toBe(202);
    expect(await idle!.json()).toEqual({ ok: true, queued: true });
    const fresh = await handleSessionMessage(
      message({ itemId: item.id, message: "Again", startFresh: true }),
      options,
    );
    expect(fresh?.status).toBe(409);
    expect(((await fresh!.json()) as { error: string }).error).toBe(START_FRESH_NOT_FINISHED);
    expect(followUps).toEqual([]);
    expect((await sessionTimeline(db, item.id)).activities.map((entry) => entry.body)).toContain(
      "Pat queued a message: Any news?",
    );
  } finally {
    await close();
  }
});

test("idle guidance survives restart", async () => {
  const { db, close } = await tempStore();
  try {
    await workspace(db);
    const item = await runningPawsOnlyItem(db, "native-idle");
    await applyWorkItemEvent(db, item.id, "blocking_question");
    const followUps: { itemId: string; body: string }[] = [];
    const first = orchestratorFor(db, followUps);
    const send = (input: Parameters<SendSessionMessage>[0]) => first.sendFromPaws(input);
    const options = {
      store: db,
      principal: PAT,
      sessionIds: [] as string[],
      send: send as SendSessionMessage,
      now: () => NOW + 5,
    };
    const a1 = await handleSessionMessage(
      message({ itemId: item.id, message: "A", requestId: "r-a" }),
      options,
    );
    const a2 = await handleSessionMessage(
      message({ itemId: item.id, message: "A", requestId: "r-a" }),
      options,
    );
    const b = await handleSessionMessage(
      message({ itemId: item.id, message: "B", requestId: "r-b" }),
      options,
    );
    expect([a1?.status, a2?.status, b?.status]).toEqual([202, 202, 202]);
    expect(followUps).toEqual([]);
    expect((await sessionTimeline(db, item.id)).activities.map((entry) => entry.body)).toEqual([
      "Pat queued a message: A",
      "Pat queued a message: B",
    ]);

    // Invariant: A new worker starts while the agent is still idle, then the agent becomes available while startup delivery and reconciliation race.
    const restarted = orchestratorFor(db, followUps);
    const racing = orchestratorFor(db, followUps);
    await applyWorkItemEvent(db, item.id, "answer_received");
    await Promise.all([
      restarted.deliverPendingSessionMessages(),
      restarted.reconcileExecution(),
      racing.deliverPendingSessionMessages(),
      racing.reconcileExecution(),
    ]);
    expect(followUps).toEqual([
      { itemId: item.id, body: "A" },
      { itemId: item.id, body: "B" },
    ]);
    const body = await sessionTimeline(db, item.id);
    expect(body.activities.map((entry) => entry.body)).toEqual([
      "Pat queued a message: A",
      "Pat queued a message: B",
      "Pat sent a message: A",
      "Pat sent a message: B",
    ]);
    expect((await audit(db)).filter((row) => row.action === "session.message.queued")).toHaveLength(
      2,
    );

    const live = await handleSessionMessage(
      message({ itemId: item.id, message: "C", requestId: "r-c" }),
      { ...options, send: (input) => restarted.sendFromPaws(input) },
    );
    expect(live?.status).toBe(200);
    const replay = await handleSessionMessage(
      message({ itemId: item.id, message: "A", requestId: "r-a" }),
      { ...options, send: (input) => restarted.sendFromPaws(input) },
    );
    expect(replay?.status).toBe(200);
    expect(followUps).toEqual([
      { itemId: item.id, body: "A" },
      { itemId: item.id, body: "B" },
      { itemId: item.id, body: "C" },
    ]);
  } finally {
    await close();
  }
});

test("the web process queues a message and the worker checks the sender again", async () => {
  const { db, close } = await tempStore();
  try {
    await workspace(db);
    const item = await runningPawsOnlyItem(db, "native-3");
    const sent: Parameters<SendSessionMessage>[0][] = [];
    const send: SendSessionMessage = async (input) => {
      sent.push(input);
      return "sent";
    };
    const response = await handleSessionMessage(
      message({ itemId: item.id, message: "Check the tests", requestId: "r2" }),
      { store: db, principal: PAT, sessionIds: [], send, queue: true, now: () => NOW + 5 },
    );
    expect(response?.status).toBe(202);
    expect(sent).toEqual([]);
    const job = (await listJobs(db)).find((row) => row.queue === SESSION_MESSAGE_JOB)!;
    expect(job).toBeDefined();
    // Invariant: The member leaves before the worker picks the job up: the message is refused.
    await syncWorkspaceMember(db, {
      workspaceId: "ws",
      userId: "user-2",
      role: "member",
      active: false,
      teamIds: [],
      now: NOW + 6,
    });
    expect(await runQueuedSessionMessage(db, job, send, () => NOW + 7)).toBe("rejected");
    expect(sent).toEqual([]);
    await syncWorkspaceMember(db, {
      workspaceId: "ws",
      userId: "user-2",
      role: "member",
      active: true,
      teamIds: [],
      now: NOW + 8,
    });
    // Invariant: An old job cannot be revived by a later permission grant. The sender must send again.
    expect(await runQueuedSessionMessage(db, job, send, () => NOW + 9)).toBe("refused");
    expect(sent).toEqual([]);
    const newRequest = await handleSessionMessage(
      message({ itemId: item.id, message: "Check the tests", requestId: "r3" }),
      { store: db, principal: PAT, sessionIds: [], send, now: () => NOW + 10 },
    );
    expect(newRequest?.status).toBe(200);
    expect(sent).toMatchObject([
      {
        itemId: item.id,
        body: "Check the tests",
        actorId: "paws:user-2",
        key: `${item.id}:user-2:r3`,
      },
    ]);
  } finally {
    await close();
  }
});

test("fresh native session starts once", async () => {
  const { db, close } = await tempStore();
  try {
    await workspace(db);
    await seed(db, (q) =>
      q.orm.insert(q.t.repositoryCatalog).values({
        repository: "acme/widgets",
        owner: "acme",
        repo: "widgets",
        remoteUrl: "https://github.com/acme/widgets.git",
        defaultBranch: "main",
        refreshedAt: NOW,
      }),
    );
    const origin = await saveAndStartWork(db, {
      actor: { workspaceId: "ws", userId: "user-1" },
      title: "Sort widgets",
      brief: "Sort widgets by colour.",
      acceptanceCriteria: "Grey sorts last.",
      repository: "acme/widgets",
      idempotencyKey: "native-origin",
      now: NOW - 10,
    });
    if (!origin.ok) throw new Error(origin.refusal.message);
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ state: "completed" })
        .where(eq(q.t.workItem.id, origin.item.id)),
    );
    const before = (await getWorkItem(db, origin.item.id))!;
    const oldStart = (await db.run((q) => workStartSteps(q, origin.item.id)))!;
    const sent: Parameters<SendSessionMessage>[0][] = [];
    const options = {
      store: db,
      principal: PAT,
      sessionIds: [] as string[],
      send: (async (input: Parameters<SendSessionMessage>[0]) => {
        sent.push(input);
        return "sent";
      }) as SendSessionMessage,
      now: () => NOW + 5,
    };
    const request = () =>
      message({
        itemId: origin.item.id,
        message: "Add sorting tests.",
        requestId: "fresh-1",
        startFresh: true,
      });
    const [first, second] = await Promise.all([
      handleSessionMessage(request(), options),
      handleSessionMessage(request(), options),
    ]);
    expect([first?.status, second?.status]).toEqual([200, 200]);
    expect(sent).toEqual([]);

    const items = await listWorkItems(db);
    expect(items).toHaveLength(2);
    const fresh = items.find((item) => item.id !== origin.item.id)!;
    expect(fresh.state).toBe("queued");
    expect(fresh.key).not.toBe(origin.item.key);
    expect(fresh.branchName).toBe(`paws/${fresh.key.toLowerCase()}`);
    expect(fresh.issue).toBeNull();
    expect(fresh.continuesItemId).toBeNull();
    expect(fresh.linkedPull).toBeNull();
    expect(fresh.brief?.issue.title).toBe("Sort widgets");
    expect(fresh.brief?.issue.description).toContain("Sort widgets by colour.");
    expect(fresh.brief?.issue.description).toContain("Add sorting tests.");
    expect(fresh.brief?.issue.acceptanceCriteria).toBe("Grey sorts last.");
    const freshStart = (await db.run((q) => workStartSteps(q, fresh.id)))!;
    expect(freshStart).toMatchObject({
      workspaceId: "ws",
      proposedBy: PAT.userId,
      startedBy: PAT.userId,
      repository: "acme/widgets",
      needsApproval: false,
      approvedBy: null,
    });
    expect(await db.run((q) => getWorkItemRepositorySteps(q, fresh.id))).toEqual({
      owner: "acme",
      repo: "widgets",
      remoteUrl: "https://github.com/acme/widgets.git",
    });
    expect(await db.run((q) => itemFiledIssuesSteps(q, origin.item.id))).toEqual([
      expect.objectContaining({
        sourceKind: "item",
        sourceRef: fresh.id,
        identifier: fresh.key,
        title: "Sort widgets",
        started: true,
      }),
    ]);
    const after = (await getWorkItem(db, origin.item.id))!;
    expect(after).toMatchObject({
      state: "completed",
      branchName: before.branchName,
      sessionId: before.sessionId,
    });
    expect((await db.run((q) => workStartSteps(q, origin.item.id)))!).toEqual(oldStart);
    const originPage = await sessionTimeline(db, origin.item.id);
    expect(originPage).toMatchObject({
      messageItemId: origin.item.id,
      startFresh: true,
    });
    expect(originPage.activities.map((entry) => [entry.kind, entry.body])).toContainEqual([
      "action",
      "Pat started fresh: Add sorting tests.",
    ]);
    expect((await audit(db)).map((row) => [row.userId, row.action])).toContainEqual([
      PAT.userId,
      "session.start_fresh",
    ]);
    // Invariant: The new session starts without the old activity.
    expect(await sessionTimeline(db, fresh.id)).toMatchObject({
      messageItemId: fresh.id,
      startFresh: false,
      activities: [],
    });

    const late = await handleSessionMessage(
      message({
        itemId: origin.item.id,
        message: "Try again.",
        requestId: "fresh-2",
        startFresh: true,
      }),
      options,
    );
    expect(late?.status).toBe(409);
    expect(((await late!.json()) as { error: string }).error).toBe(
      "This work already started fresh. Continue on the new session instead.",
    );
    expect(await listWorkItems(db)).toHaveLength(2);
  } finally {
    await close();
  }
});

test("fresh native start refuses an observer and an active target", async () => {
  const { db, close } = await tempStore();
  try {
    await workspace(db);
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.workspaceUser).values({
          id: "user-3",
          linearUserId: "linear-3",
          name: "Ola",
          email: "ola@example.com",
        }),
      (q) =>
        q.orm.insert(q.t.workspaceMember).values({
          workspaceId: "ws",
          userId: "user-3",
          role: "observer",
          source: "linear",
          active: 1,
          checkedAt: NOW,
        }),
    );
    const active = await runningPawsOnlyItem(db, "native-6");
    const options = (principal: { workspaceId: string; userId: string }) => ({
      store: db,
      principal,
      sessionIds: [] as string[],
      send: (async () => "sent") as SendSessionMessage,
      now: () => NOW + 5,
    });
    const activeStart = await handleSessionMessage(
      message({ itemId: active.id, message: "Start again.", requestId: "r1", startFresh: true }),
      options(PAT),
    );
    expect(activeStart?.status).toBe(409);
    expect(((await activeStart!.json()) as { error: string }).error).toBe(START_FRESH_NOT_FINISHED);
    await applyWorkItemEvent(db, active.id, "blocking_question");
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ state: "completed" }).where(eq(q.t.workItem.id, active.id)),
    );
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ ownerUserId: PAT.userId })
        .where(eq(q.t.workItem.id, active.id)),
    );
    const denied = await handleSessionMessage(
      message({ itemId: active.id, message: "Start again.", requestId: "r2", startFresh: true }),
      options({ workspaceId: "ws", userId: "user-3" }),
    );
    expect(denied?.status).toBe(403);
    expect(await listWorkItems(db)).toHaveLength(1);
  } finally {
    await close();
  }
});

test("a queued fresh native start rechecks the repository on the worker", async () => {
  const { db, close } = await tempStore();
  try {
    await workspace(db);
    await seed(db, (q) =>
      q.orm.insert(q.t.repositoryCatalog).values({
        repository: "acme/widgets",
        owner: "acme",
        repo: "widgets",
        remoteUrl: "https://github.com/acme/widgets.git",
        defaultBranch: "main",
        refreshedAt: NOW,
      }),
    );
    const origin = await saveAndStartWork(db, {
      actor: { workspaceId: "ws", userId: "user-1" },
      title: "Sort widgets",
      brief: "Sort widgets by colour.",
      repository: "acme/widgets",
      idempotencyKey: "queued-origin",
      now: NOW - 10,
    });
    if (!origin.ok) throw new Error(origin.refusal.message);
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ state: "completed" })
        .where(eq(q.t.workItem.id, origin.item.id)),
    );
    const sent: Parameters<SendSessionMessage>[0][] = [];
    const send = (async (input: Parameters<SendSessionMessage>[0]) => {
      sent.push(input);
      return "sent" as const;
    }) as SendSessionMessage;
    const response = await handleSessionMessage(
      message({
        itemId: origin.item.id,
        message: "Add sorting tests.",
        requestId: "queued-fresh",
        startFresh: true,
      }),
      { store: db, principal: PAT, sessionIds: [], send, queue: true, now: () => NOW + 5 },
    );
    expect(response?.status).toBe(202);
    const job = (await listJobs(db)).find((row) => row.queue === SESSION_MESSAGE_JOB)!;
    expect(job).toBeDefined();
    // Invariant: The repository is gone before the worker takes the job.
    await seed(db, (q) => q.orm.delete(q.t.repositoryCatalog));
    expect(await runQueuedSessionMessage(db, job, send, () => NOW + 6)).toBe("rejected");
    expect(sent).toEqual([]);
    expect(await listWorkItems(db)).toHaveLength(1);
    await seed(db, (q) =>
      q.orm.insert(q.t.repositoryCatalog).values({
        repository: "acme/widgets",
        owner: "acme",
        repo: "widgets",
        remoteUrl: "https://github.com/acme/widgets.git",
        defaultBranch: "main",
        refreshedAt: NOW,
      }),
    );
    const retried = await handleSessionMessage(
      message({
        itemId: origin.item.id,
        message: "Add sorting tests.",
        requestId: "queued-fresh",
        startFresh: true,
      }),
      { store: db, principal: PAT, sessionIds: [], send, now: () => NOW + 7 },
    );
    expect(retried?.status).toBe(200);
    expect(await listWorkItems(db)).toHaveLength(2);
  } finally {
    await close();
  }
});

test("a queued fresh start of an issue is refused in the web process, and read again on the worker", async () => {
  const { db, close } = await tempStore();
  try {
    await workspace(db);
    const issue = { provider: "tracker", externalId: "issue-1", key: "WID-1" };
    const content = {
      ...{ instance: "tracker", issue, closingLine: "Fixes WID-1" },
      brief: { externalId: "issue-1", key: "WID-1", title: "Sort widgets", description: null },
    };
    const owner = { workspaceId: "ws", userId: "user-1" };
    const startAgain = (eventKey: string) =>
      startWorkFromIssue(db, { ...content, eventKey, owner }, { now: () => NOW });
    expect(await startAgain("event-1")).toEqual({ kind: "started" });
    const [origin] = await listWorkItems(db);
    await setState(db, origin!.id, "cancelled");
    let accepted = false;
    const freshIssue: ReadFreshIssue = async () =>
      accepted ? { kind: "ready", content } : { kind: "not_accepted" };
    const send: SendSessionMessage = async () => "rejected";
    const queued = async (requestId: string, reader: ReadFreshIssue | undefined = freshIssue) => {
      const response = await handleSessionMessage(
        message({ itemId: origin!.id, message: "Go on.", requestId, startFresh: true }),
        {
          ...{ store: db, principal: PAT, sessionIds: [], send, queue: true, now: () => NOW + 5 },
          ...(reader ? { freshIssue: reader } : {}),
        },
      );
      return { status: response!.status, body: await response!.json() };
    };
    const jobs = async () =>
      (await listJobs(db)).filter((row) => row.queue === SESSION_MESSAGE_JOB);
    const work = async () =>
      await runQueuedSessionMessage(db, (await jobs()).at(-1)!, send, () => NOW + 6, freshIssue);
    expect(await queued("gone")).toEqual({
      status: 409,
      body: {
        error:
          "The issue is gone, closed or no longer set up for Paws, so this work can't start fresh.",
      },
    });
    expect(await jobs()).toEqual([]);

    accepted = true;
    expect((await queued("closed-later")).status).toBe(202);
    accepted = false;
    expect(await work()).toBe("rejected");
    accepted = true;
    expect(await startAgain("event-2")).toEqual({ kind: "started" });
    expect((await queued("already-open")).status).toBe(202);
    expect(await work()).toBe("rejected");
    expect(await listWorkItems(db)).toHaveLength(2);

    const open = (await listWorkItems(db)).find((item) => item.id !== origin!.id)!;
    await setState(db, open.id, "cancelled");
    expect((await queued("now")).status).toBe(202);
    expect(await work()).toBe("sent");
    expect(await listWorkItems(db)).toHaveLength(3);
  } finally {
    await close();
  }
});

test("fresh native start refuses a dismissed proposal that never started", async () => {
  const { db, close } = await tempStore();
  try {
    await workspace(db);
    const saved = await saveWork(db, {
      actor: { workspaceId: "ws", userId: "user-1" },
      title: "Sort widgets",
      brief: "Sort widgets by colour.",
      repository: null,
      idempotencyKey: "dismissed-proposal",
      needsApproval: true,
      now: NOW - 10,
    });
    if (!saved.ok) throw new Error(saved.refusal.message);
    const dismissed = await dismissWork(db, {
      actor: { workspaceId: "ws", userId: "user-1" },
      itemId: saved.item.id,
      now: NOW - 5,
    });
    expect(dismissed.ok).toBe(true);
    const response = await handleSessionMessage(
      message({
        itemId: saved.item.id,
        message: "Continue.",
        requestId: "fresh-dismissed",
        startFresh: true,
      }),
      {
        store: db,
        principal: PAT,
        sessionIds: [],
        send: (async () => "sent") as SendSessionMessage,
        now: () => NOW + 5,
      },
    );
    expect(response?.status).toBe(409);
    expect(((await response!.json()) as { error: string }).error).toBe(
      "Start fresh begins from work that has started.",
    );
    expect(await listWorkItems(db)).toHaveLength(1);
    expect(await sessionTimeline(db, saved.item.id)).toMatchObject({
      messageItemId: null,
      startFresh: false,
    });
  } finally {
    await close();
  }
});

test("fresh native start ignores New work keys that only look like fresh starts", async () => {
  const { db, close } = await tempStore();
  try {
    await workspace(db);
    await seed(db, (q) =>
      q.orm.insert(q.t.repositoryCatalog).values({
        repository: "acme/widgets",
        owner: "acme",
        repo: "widgets",
        remoteUrl: "https://github.com/acme/widgets.git",
        defaultBranch: "main",
        refreshedAt: NOW,
      }),
    );
    const origin = await saveAndStartWork(db, {
      actor: { workspaceId: "ws", userId: "user-1" },
      title: "Sort widgets",
      brief: "Sort widgets by colour.",
      repository: "acme/widgets",
      idempotencyKey: "collision-origin",
      now: NOW - 10,
    });
    if (!origin.ok) throw new Error(origin.refusal.message);
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ state: "completed" })
        .where(eq(q.t.workItem.id, origin.item.id)),
    );
    const lookalike = await saveAndStartWork(db, {
      actor: { workspaceId: "ws", userId: "user-1" },
      title: "Unrelated work",
      brief: "Does not come from the finished session.",
      repository: "acme/widgets",
      idempotencyKey: `session.start_fresh:${origin.item.id}:not-this-request`,
      now: NOW - 8,
    });
    if (!lookalike.ok) throw new Error(lookalike.refusal.message);
    const options = {
      store: db,
      principal: PAT,
      sessionIds: [] as string[],
      send: (async () => "sent") as SendSessionMessage,
      now: () => NOW + 5,
    };
    const started = await handleSessionMessage(
      message({
        itemId: origin.item.id,
        message: "Add sorting tests.",
        requestId: "fresh-real",
        startFresh: true,
      }),
      options,
    );
    expect(started?.status).toBe(200);
    let items = await listWorkItems(db);
    expect(items).toHaveLength(3);
    const fresh = items.find(
      (item) => item.id !== origin.item.id && item.id !== lookalike.item.id,
    )!;
    expect(fresh.state).toBe("queued");
    expect(fresh.brief?.issue.description).toContain("Add sorting tests.");

    const second = await saveAndStartWork(db, {
      actor: { workspaceId: "ws", userId: "user-1" },
      title: "Sort more widgets",
      brief: "Sort more widgets by colour.",
      repository: "acme/widgets",
      idempotencyKey: "collision-origin-2",
      now: NOW - 9,
    });
    if (!second.ok) throw new Error(second.refusal.message);
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ state: "completed" })
        .where(eq(q.t.workItem.id, second.item.id)),
    );
    const taken = await saveAndStartWork(db, {
      actor: { workspaceId: "ws", userId: "user-1" },
      title: "Already took the key",
      brief: "Does not come from the second finished session.",
      repository: "acme/widgets",
      idempotencyKey: `session.start_fresh:${second.item.id}:taken`,
      now: NOW - 7,
    });
    if (!taken.ok) throw new Error(taken.refusal.message);
    const collision = await handleSessionMessage(
      message({
        itemId: second.item.id,
        message: "Continue.",
        requestId: "taken",
        startFresh: true,
      }),
      options,
    );
    expect(collision?.status).toBe(409);
    expect(((await collision!.json()) as { error: string }).error).toBe(
      "That request id is already used by other work. Try Start fresh again.",
    );
    expect(await db.run((q) => itemFiledIssuesSteps(q, second.item.id))).toEqual([]);
    items = await listWorkItems(db);
    expect(items).toHaveLength(5);
    expect(items.find((item) => item.id === taken.item.id)?.state).toBe("queued");
  } finally {
    await close();
  }
});

test("fresh native start rolls back a proposal refused at admission", async () => {
  const { db, close } = await tempStore();
  try {
    await workspace(db);
    await seed(db, (q) =>
      q.orm.insert(q.t.repositoryCatalog).values({
        repository: "acme/widgets",
        owner: "acme",
        repo: "widgets",
        remoteUrl: "https://github.com/acme/widgets.git",
        defaultBranch: "main",
        refreshedAt: NOW,
      }),
    );
    const origin = await saveAndStartWork(db, {
      actor: { workspaceId: "ws", userId: "user-1" },
      title: "Sort widgets",
      brief: "Sort widgets by colour.",
      repository: "acme/widgets",
      idempotencyKey: "rollback-origin",
      now: NOW - 10,
    });
    if (!origin.ok) throw new Error(origin.refusal.message);
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ state: "completed" })
        .where(eq(q.t.workItem.id, origin.item.id)),
    );
    const options = {
      store: db,
      principal: PAT,
      sessionIds: [] as string[],
      send: (async () => "sent") as SendSessionMessage,
      now: () => NOW + 5,
    };
    await db.run((q) =>
      q.exec(
        q.orm.execute(
          sql`CREATE FUNCTION fail_fresh_admission() RETURNS trigger AS $$ BEGIN DELETE FROM repository_catalog WHERE repository = 'acme/widgets'; RETURN NEW; END $$ LANGUAGE plpgsql`,
        ),
      ),
    );
    await db.run((q) =>
      q.exec(
        q.orm.execute(
          sql`CREATE TRIGGER fail_fresh_admission AFTER INSERT ON work_start FOR EACH ROW WHEN (NEW.idempotency_key LIKE 'session.start_fresh:%') EXECUTE FUNCTION fail_fresh_admission()`,
        ),
      ),
    );
    const refused = await handleSessionMessage(
      message({
        itemId: origin.item.id,
        message: "Add sorting tests.",
        requestId: "fresh-retry",
        startFresh: true,
      }),
      options,
    );
    expect(refused?.status).toBe(409);
    expect(await listWorkItems(db)).toHaveLength(1);
    await db.run((q) =>
      q.exec(q.orm.execute(sql`DROP TRIGGER fail_fresh_admission ON work_start`)),
    );
    const retried = await handleSessionMessage(
      message({
        itemId: origin.item.id,
        message: "Add sorting tests.",
        requestId: "fresh-retry",
        startFresh: true,
      }),
      options,
    );
    expect(retried?.status).toBe(200);
    let items = await listWorkItems(db);
    expect(items).toHaveLength(2);
    const fresh = items.find((item) => item.id !== origin.item.id)!;
    expect(fresh.state).toBe("queued");
    expect(fresh.sessionId).not.toBe(fresh.id);

    const second = await saveAndStartWork(db, {
      actor: { workspaceId: "ws", userId: "user-1" },
      title: "Sort more widgets",
      brief: "Sort more widgets by colour.",
      repository: "acme/widgets",
      idempotencyKey: "rollback-origin-2",
      now: NOW - 9,
    });
    if (!second.ok) throw new Error(second.refusal.message);
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ state: "completed" })
        .where(eq(q.t.workItem.id, second.item.id)),
    );
    await db.run((q) =>
      q.exec(
        q.orm.execute(
          sql`CREATE TRIGGER fail_fresh_admission AFTER INSERT ON work_start FOR EACH ROW WHEN (NEW.idempotency_key LIKE 'session.start_fresh:%') EXECUTE FUNCTION fail_fresh_admission()`,
        ),
      ),
    );
    const refusedAgain = await handleSessionMessage(
      message({
        itemId: second.item.id,
        message: "Add more tests.",
        requestId: "fresh-refused",
        startFresh: true,
      }),
      options,
    );
    expect(refusedAgain?.status).toBe(409);
    await db.run((q) =>
      q.exec(q.orm.execute(sql`DROP TRIGGER fail_fresh_admission ON work_start`)),
    );
    const otherRequest = await handleSessionMessage(
      message({
        itemId: second.item.id,
        message: "Add more tests.",
        requestId: "fresh-after-refusal",
        startFresh: true,
      }),
      options,
    );
    expect(otherRequest?.status).toBe(200);
    items = await listWorkItems(db);
    expect(items).toHaveLength(4);
    const secondFresh = items.find(
      (item) => item.id !== origin.item.id && item.id !== fresh.id && item.id !== second.item.id,
    )!;
    expect(secondFresh.state).toBe("queued");
    await db.run((q) => q.exec(q.orm.execute(sql`DROP FUNCTION fail_fresh_admission()`)));
  } finally {
    await close();
  }
});

test("Stop from the session page reaches work with no Linear session and names who stopped it", async () => {
  const { db, close } = await tempStore();
  try {
    await workspace(db);
    const item = await runningPawsOnlyItem(db, "native-4");
    const orchestrator = orchestratorFor(db);
    const controls = createExecutionControls({
      db,
      bus: orchestrator.bus,
      getPort: () => orchestrator,
      now: () => NOW + 5,
    });
    const view = await controls.handle(
      new Request(`https://paws.example/api/execution-controls?itemId=${item.id}`),
      { ...PAT, role: "member" } as never,
      [],
    );
    expect(view?.status).toBe(200);
    expect(((await view!.json()) as { actions: string[] }).actions).toContain("stop");
    const stop = await controls.handle(
      new Request("https://paws.example/api/execution-controls", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          itemId: item.id,
          workItemId: item.id,
          version: item.version,
          action: "stop",
        }),
      }),
      { ...PAT, role: "member" } as never,
      [],
    );
    expect(stop?.status).toBe(200);
    expect((await getWorkItem(db, item.id))!.state).toBe("cancelled");
    expect((await sessionTimeline(db, item.id)).activities.map((entry) => entry.body)).toContain(
      "Pat stopped the work.",
    );
    expect((await audit(db)).map((row) => [row.userId, row.action])).toContainEqual([
      "user-2",
      "execution.stop",
    ]);
    expect(
      (await listOutbox(db)).filter((row) => row.target === "linear" && row.status === "pending"),
    ).toEqual([]);
  } finally {
    await close();
  }
});

test("a member who may answer is refused a bypass, and the refusal is recorded", async () => {
  const { db, close } = await tempStore();
  try {
    await workspace(db, ["user-1"]);
    const item = await runningPawsOnlyItem(db, "native-5");
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ ownerUserId: PAT.userId })
        .where(eq(q.t.workItem.id, item.id)),
    );
    await applyWorkItemEvent(db, item.id, "blocking_question");
    const orchestrator = orchestratorFor(db);
    const question = await openQuestionPg(db, {
      itemId: item.id,
      sessionId: item.sessionId,
      body: "Should grey count as a colour?",
      options: ["Yes", "No"],
      now: NOW,
    });
    const answered = await handleQuestionAnswer(
      new Request(`https://paws.example${QUESTION_ANSWER_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ questionId: question.id, answer: "Yes" }),
      }),
      {
        store: db,
        principal: PAT,
        sessionIds: [],
        submit: (input) => orchestrator.answerFromPaws(input),
        now: () => NOW + 5,
      },
    );
    expect(answered?.status).toBe(200);

    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ ownerUserId: "user-1" }).where(eq(q.t.workItem.id, item.id)),
    );
    const { question: bypass } = await openLinkAskPg(db, {
      asker: { itemId: item.id, runId: null, sessionId: item.sessionId },
      kind: "bypass",
      head: "7f65200aa",
      link: "https://paws.example/dashboard/issues/native-5#bypass",
      detail: "Closeout's test check failed.",
      answerers: [],
      now: NOW + 10,
    });
    const decide = (userId: string) =>
      handleLinkAskAnswer(
        new Request(`https://paws.example${LINK_ASK_ANSWER_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            questionId: bypass.id,
            decision: "approve",
            bypasses: [{ checkId: "test", reason: "Flaky on main." }],
          }),
        }),
        {
          store: db,
          principal: { workspaceId: "ws", userId },
          sessionIds: [],
          submit: (input) => orchestrator.decideLinkAsk(input),
          now: () => NOW + 20,
        },
      );
    expect((await decide("user-2"))?.status).toBe(403);
    expect((await getQuestion(db, bypass.id))?.status).toBe("open");
    expect((await audit(db)).map((row) => [row.userId, row.action])).toContainEqual([
      "user-2",
      "decision.refused",
    ]);
  } finally {
    await close();
  }
});

test("paused guidance waits until the task resumes without resuming it", async () => {
  const { db, close } = await tempStore();
  try {
    await workspace(db);
    const item = await runningPawsOnlyItem(db, "native-paused");
    await applyWorkItemEvent(db, item.id, "pause");
    const followUps: { itemId: string; body: string }[] = [];
    const orchestrator = orchestratorFor(db, followUps);
    const response = await handleSessionMessage(
      message({ itemId: item.id, message: "Wait for me", requestId: "r-pause" }),
      {
        store: db,
        principal: PAT,
        sessionIds: [],
        send: (input) => orchestrator.sendFromPaws(input),
        now: () => NOW + 5,
      },
    );
    expect(response?.status).toBe(202);
    expect(followUps).toEqual([]);
    expect((await getWorkItem(db, item.id))!.state).toBe("paused");
    await orchestrator.reconcileExecution();
    expect(followUps).toEqual([]);
    await applyWorkItemEvent(db, item.id, "resume");
    await orchestrator.reconcileExecution();
    expect(followUps).toEqual([{ itemId: item.id, body: "Wait for me" }]);
  } finally {
    await close();
  }
});

test("stopped work refuses guidance and pending messages are not delivered", async () => {
  const { db, close } = await tempStore();
  try {
    await workspace(db);
    const item = await runningPawsOnlyItem(db, "native-stopped");
    await applyWorkItemEvent(db, item.id, "blocking_question");
    const followUps: { itemId: string; body: string }[] = [];
    const orchestrator = orchestratorFor(db, followUps);
    const options = {
      store: db,
      principal: PAT,
      sessionIds: [] as string[],
      send: (input: { itemId: string; body: string; key: string; actorId: string }) =>
        orchestrator.sendFromPaws(input),
      now: () => NOW + 5,
    };
    const pending = await handleSessionMessage(
      message({ itemId: item.id, message: "Pending", requestId: "r-pending" }),
      options,
    );
    expect(pending?.status).toBe(202);
    await applyWorkItemEvent(db, item.id, "cancel");
    await orchestrator.reconcileExecution();
    expect(followUps).toEqual([]);
    const refused = await handleSessionMessage(
      message({ itemId: item.id, message: "After stop", requestId: "r-stop" }),
      options,
    );
    expect(refused?.status).toBe(409);
    const activities = (await sessionTimeline(db, item.id)).activities.map((entry) => entry.body);
    expect(activities).toContain(
      "Pat's message was not delivered: Pending (This work has stopped and no longer takes messages.)",
    );
    expect(activities).toContain(
      "Pat's message was not delivered: After stop (This work has stopped and no longer takes messages.)",
    );
    expect((await audit(db)).filter((row) => row.action === "session.message.refused")).not.toEqual(
      [],
    );
  } finally {
    await close();
  }
});

test("lost access and a replaced session prevent delivery", async () => {
  for (const mode of ["access", "session"] as const) {
    const { db, close } = await tempStore();
    try {
      await workspace(db);
      const item = await runningPawsOnlyItem(db, `native-${mode}`);
      await applyWorkItemEvent(db, item.id, "blocking_question");
      const followUps: { itemId: string; body: string }[] = [];
      const orchestrator = orchestratorFor(db, followUps);
      const response = await handleSessionMessage(
        message({ itemId: item.id, message: "Hold this", requestId: `r-${mode}` }),
        {
          store: db,
          principal: PAT,
          sessionIds: [],
          send: (input) => orchestrator.sendFromPaws(input),
          now: () => NOW + 5,
        },
      );
      expect(response?.status).toBe(202);
      if (mode === "access")
        await syncWorkspaceMember(db, {
          workspaceId: "ws",
          userId: "user-2",
          role: "member",
          active: false,
          teamIds: [],
          now: NOW + 6,
        });
      else
        await seed(db, (q) =>
          q.orm
            .update(q.t.workItem)
            .set({ sessionId: "replaced-session" })
            .where(eq(q.t.workItem.id, item.id)),
        );
      await applyWorkItemEvent(db, item.id, "answer_received");
      await orchestrator.reconcileExecution();
      expect(followUps).toEqual([]);
      const activities = (await sessionTimeline(db, item.id)).activities.map((entry) => entry.body);
      expect(
        activities.some((body) => body.startsWith("Pat's message was not delivered: Hold this")),
      ).toBe(true);
      expect((await audit(db)).some((row) => row.action === "session.message.refused")).toBe(true);
    } finally {
      await close();
    }
  }
});

test("a denied sender's message is refused without blocking the next one", async () => {
  const { db, close } = await tempStore();
  try {
    await workspace(db);
    const item = await runningPawsOnlyItem(db, "native-denied");
    await applyWorkItemEvent(db, item.id, "blocking_question");
    const followUps: { itemId: string; body: string }[] = [];
    const orchestrator = orchestratorFor(db, followUps);
    const send = (input: Parameters<SendSessionMessage>[0]) => orchestrator.sendFromPaws(input);
    const queued = await handleSessionMessage(
      message({ itemId: item.id, message: "A", requestId: "r-a" }),
      {
        store: db,
        principal: PAT,
        sessionIds: [],
        send,
        now: () => NOW + 5,
      },
    );
    expect(queued?.status).toBe(202);
    await syncWorkspaceMember(db, {
      workspaceId: "ws",
      userId: "user-2",
      role: "member",
      active: false,
      teamIds: [],
      now: NOW + 6,
    });
    const next = await handleSessionMessage(
      message({ itemId: item.id, message: "B", requestId: "r-b" }),
      {
        store: db,
        principal: { workspaceId: "ws", userId: "user-1" },
        sessionIds: [],
        send,
        now: () => NOW + 7,
      },
    );
    expect(next?.status).toBe(202);
    await applyWorkItemEvent(db, item.id, "answer_received");
    await orchestrator.reconcileExecution();
    expect(followUps).toEqual([{ itemId: item.id, body: "B" }]);
    await syncWorkspaceMember(db, {
      workspaceId: "ws",
      userId: "user-2",
      role: "member",
      active: true,
      teamIds: [],
      now: NOW + 8,
    });
    await orchestrator.reconcileExecution();
    expect(followUps).toEqual([{ itemId: item.id, body: "B" }]);
    const activities = (await sessionTimeline(db, item.id)).activities.map((entry) => entry.body);
    expect(activities).toContain(
      "Pat's message was not delivered: A (The sender can no longer reach this work.)",
    );
    expect(activities).toContain("Sam sent a message: B");
  } finally {
    await close();
  }
});

test("a queued worker message delivers A then B once across startup", async () => {
  const { db, close } = await tempStore();
  try {
    await workspace(db);
    const item = await runningPawsOnlyItem(db, "native-queued");
    await applyWorkItemEvent(db, item.id, "blocking_question");
    const first = orchestratorFor(db);
    const send = (requestId: string, body: string) =>
      handleSessionMessage(message({ itemId: item.id, message: body, requestId }), {
        store: db,
        principal: PAT,
        sessionIds: [],
        send: (input) => first.sendFromPaws(input),
        queue: true,
        now: () => NOW + 5,
      });
    expect((await send("r-a", "A"))?.status).toBe(202);
    expect((await send("r-a", "A"))?.status).toBe(202);
    expect((await send("r-b", "B"))?.status).toBe(202);
    const jobs = (await listJobs(db)).filter((job) => job.queue === SESSION_MESSAGE_JOB);
    expect(jobs).toHaveLength(2);
    const followUps: { itemId: string; body: string }[] = [];
    const restarted = orchestratorFor(db, followUps);
    const racing = orchestratorFor(db, followUps);
    await applyWorkItemEvent(db, item.id, "answer_received");
    const outcomes = await Promise.all([
      ...jobs.map((job) =>
        runQueuedSessionMessage(
          db,
          job,
          (input) => restarted.sendFromPaws(input),
          () => NOW + 1_000,
        ),
      ),
      restarted.deliverPendingSessionMessages(),
      racing.deliverPendingSessionMessages(),
      restarted.reconcileExecution(),
    ]);
    expect(
      outcomes.slice(0, jobs.length).every((outcome) => outcome === "sent" || outcome === "queued"),
    ).toBe(true);
    expect(followUps).toEqual([
      { itemId: item.id, body: "A" },
      { itemId: item.id, body: "B" },
    ]);
  } finally {
    await close();
  }
});

test("an expired guidance claim cannot settle or release its replacement", async () => {
  const { db, close } = await tempStore();
  try {
    await workspace(db);
    const item = await runningPawsOnlyItem(db, "native-claim-fence");
    const { message: row } = await insertSessionMessageOnce(db, {
      itemId: item.id,
      sessionId: item.sessionId,
      workspaceId: PAT.workspaceId,
      userId: PAT.userId,
      body: "Hold this",
      requestKey: "native-claim-fence-key",
      now: NOW,
    });
    const old = NOW + 1;
    const fresh = NOW + 60_002;
    expect(await db.run((q) => claimSessionMessageSteps(q, row.id, old, old - 60_000))).toBe(true);
    expect(await db.run((q) => claimSessionMessageSteps(q, row.id, fresh, fresh - 60_000))).toBe(
      true,
    );
    expect(await finishSessionMessage(db, row.id, "delivered", null, fresh + 1, old)).toBe(false);
    await db.run((q) => releaseSessionMessageSteps(q, row.id, old, fresh + 2));
    expect(await getSessionMessageByKey(db, row.requestKey)).toMatchObject({
      state: "delivering",
      updatedAt: fresh,
    });
    expect(await finishSessionMessage(db, row.id, "delivered", null, fresh + 3, fresh)).toBe(true);
  } finally {
    await close();
  }
});

test("a question from before Paws only made code changes can't start fresh", async () => {
  const { db, close } = await tempStore();
  try {
    await workspace(db);
    const origin = await saveAndStartWork(db, {
      actor: { workspaceId: "ws", userId: "user-1" },
      title: "Sort widgets",
      brief: "How are widgets sorted?",
      idempotencyKey: "native-question",
      now: NOW - 10,
    });
    if (!origin.ok) throw new Error(origin.refusal.message);
    const { id } = origin.item;
    await db.run((q) => savedWithoutCode(q, id));
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ state: "completed" }).where(eq(q.t.workItem.id, id)),
    );
    const answer = await handleSessionMessage(
      message({ itemId: id, message: "Again", requestId: "fresh-old", startFresh: true }),
      { store: db, principal: PAT, sessionIds: [], send: async () => "sent", now: () => NOW },
    );
    expect(answer?.status).toBe(409);
    expect(((await answer!.json()) as { error: string }).error).toContain("code changes");
    expect(await db.run((q) => q.all(q.orm.select().from(q.t.workItem)))).toHaveLength(1);
  } finally {
    await close();
  }
});
