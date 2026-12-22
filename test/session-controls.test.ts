import { expect, test } from "bun:test";
import { asc, eq } from "drizzle-orm";
import { FakeClock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  applyWorkItemEvent,
  beginImplementRun,
  getWorkItem,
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
  SESSION_MESSAGE_NOT_RUNNING,
  SESSION_MESSAGE_PATH,
  START_FRESH_NOT_FINISHED,
  START_FRESH_SUPERSEDED,
  handleSessionMessage,
  runQueuedSessionMessage,
  type SendSessionMessage,
} from "../src/session-controls";
import { saveAndStartWork } from "../src/work-start";
import { openLinkAskPg, openQuestionPg } from "./questions";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { sessionTimeline } from "./session-timeline";

const NOW = 1_700_000_000_000;
const PAT = { workspaceId: "ws", userId: "user-2" };

/** A workspace with two members: Sam, an admin when asked, and Pat. */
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

/** Running work with no source: no Linear issue and no Linear session, only its Paws session. */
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
    store: db,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    pawsRoot: "/tmp/paws-session-controls",
    tracker: null,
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

test("a message to idle work with no Linear session says it waits for a running agent", async () => {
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
    expect(idle?.status).toBe(409);
    expect(((await idle!.json()) as { error: string }).error).toBe(SESSION_MESSAGE_NOT_RUNNING);
    const fresh = await handleSessionMessage(
      message({ itemId: item.id, message: "Again", startFresh: true }),
      options,
    );
    expect(fresh?.status).toBe(409);
    expect(((await fresh!.json()) as { error: string }).error).toBe(START_FRESH_NOT_FINISHED);
    expect(followUps).toEqual([]);
    expect(
      (await sessionTimeline(db, item.id)).activities.some((entry) => entry.kind === "action"),
    ).toBe(false);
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
    // The member leaves before the worker picks the job up: the message is refused.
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
    expect(await runQueuedSessionMessage(db, job, send, () => NOW + 9)).toBe("sent");
    expect(sent).toMatchObject([
      {
        itemId: item.id,
        body: "Check the tests",
        actorId: "paws:user-2",
        key: `${item.id}:user-2:r2`,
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
      mode: "code",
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
      mode: "code",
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
    // The old session stays finished with its own history and start record.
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
    // The new session starts without the old activity.
    expect(await sessionTimeline(db, fresh.id)).toMatchObject({
      messageItemId: fresh.id,
      startFresh: false,
      activities: [],
    });

    // Reusing the old target under another request is superseded.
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
    expect(((await late!.json()) as { error: string }).error).toBe(START_FRESH_SUPERSEDED);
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
    // Pat started the work, but an observer still may not start a new session.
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
      mode: "code",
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
    // The repository is gone before the worker takes the job.
    await seed(db, (q) => q.orm.delete(q.t.repositoryCatalog));
    expect(await runQueuedSessionMessage(db, job, send, () => NOW + 6)).toBe("rejected");
    expect(sent).toEqual([]);
    expect(await listWorkItems(db)).toHaveLength(1);
    // A later attempt after reconnecting the repository starts one new session.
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
    // Work with no issue is decided by its starter and the admins (PAS-4250): Pat started it.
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

    // Sam started the work now, so Pat is a member with no say on it and is refused the bypass.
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
