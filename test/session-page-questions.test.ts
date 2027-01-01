import { fixtureRepositoryConfig } from "./fixture-agents";
import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { FakeClock, JOB_KIND } from "../src/core";
import {
  JobLoop,
  syncSessionMirrorProvidersSteps,
  OutboxDispatcher,
  QUESTIONS_NOT_MIRRORED,
  applyWorkItemEvent,
  beginImplementRun,
  enqueueOutboxOnce,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  listOutbox,
  syncWorkspaceMember,
  type Db,
} from "../src/db";
import { linearSourceDefinition } from "../packages/plugin-linear/src/linear";
import { attachOrchestrator } from "../src/loop";
import {
  LINK_ASK_ANSWER_PATH,
  QUESTION_ANSWER_PATH,
  getQuestion,
  handleLinkAskAnswer,
  handleQuestionAnswer,
} from "../src/questions";
import { readAlerts } from "../src/alerts";
import { askPg, openLinkAskPg, openQuestionPg } from "./questions";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { sessionTimeline } from "./session-timeline";
import { saveTrackerValues, withTrackers } from "./tracker-settings";

const NOW = 1_700_000_000_000;
const principal = { workspaceId: "ws", userId: "user-2" };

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

async function pawsOnlyItem(db: Db, id: string, ownerUserId: string | null = null) {
  await insertQueuedItem(db, { id, title: "Sort widgets" });
  await seed(db, (q) =>
    q.orm
      .update(q.t.workItem)
      .set({ linearIssueId: null, linearIdentifier: null, sessionKey: null, ownerUserId })
      .where(eq(q.t.workItem.id, id)),
  );
  await beginImplementRun(db, id, NOW - 10);
  await applyWorkItemEvent(db, id, "blocking_question");
  return (await getWorkItem(db, id))!;
}

function orchestratorFor(db: Db) {
  const clock = new FakeClock(NOW + 1_000);
  return attachOrchestrator({
    readRepositoryConfig: fixtureRepositoryConfig,
    store: db,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    pawsRoot: "/tmp/paws-session-page-questions",
    clock,
  });
}

const mirror = (db: Db, on: boolean) =>
  saveTrackerValues(db, { mirrorQuestions: on }, { definition: linearSourceDefinition });

test("the person who started work with no source answers in Paws, it resumes and nothing goes to Linear", async () => {
  const { db, close } = await tempStore();
  try {
    await workspace(db);
    const item = await pawsOnlyItem(db, "native-1", principal.userId);
    const question = await openQuestionPg(db, {
      itemId: item.id,
      sessionId: item.sessionId,
      body: "Should grey count as a colour?",
      options: ["Yes", "No"],
      now: NOW,
    });
    const orchestrator = orchestratorFor(db);
    const response = await handleQuestionAnswer(
      new Request(`https://paws.example${QUESTION_ANSWER_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ questionId: question.id, answer: "Yes" }),
      }),
      {
        store: db,
        principal,
        sessionIds: [],
        submit: (input) => orchestrator.answerFromPaws(input),
        now: () => NOW + 5,
      },
    );
    expect(response?.status).toBe(200);
    expect(await getQuestion(db, question.id)).toMatchObject({
      status: "answered",
      answer: "Yes",
      answeredBy: "linear-2",
    });
    expect((await listJobs(db)).some((job) => job.queue === JOB_KIND.resume)).toBe(true);
    expect((await listOutbox(db)).filter((row) => row.target === "linear")).toEqual([]);

    const page = await sessionTimeline(db, item.id);
    expect(page).toMatchObject({ pawsOnly: true, mirrorQuestions: false, openQuestionId: null });
    expect(page.questions).toEqual([
      expect.objectContaining({
        id: question.id,
        status: "answered",
        answer: "Yes",
        answeredByName: "Pat",
      }),
    ]);
  } finally {
    await close();
  }
});

test("with the mirror off a question stays out of Linear and other activity still goes", async () => {
  const { db: opened, close } = await tempStore();
  const db = withTrackers(opened, [linearSourceDefinition]);
  try {
    await workspace(db);
    const item = await insertQueuedItem(db, { id: "PAS-7", sessionKey: "ses_7", title: "Policy" });
    await seed(
      db,
      (q) =>
        q.orm
          .update(q.t.workItem)
          .set({
            sessionKey: null,
            issueProvider: "linear",
            issueExternalId: "issue-7",
            issueKey: "PAS-7",
          })
          .where(eq(q.t.workItem.id, item.id)),
      (q) =>
        q.orm.insert(q.t.workStart).values({
          itemId: item.id,
          workspaceId: "ws",
          idempotencyKey: item.id,
          mode: "code",
          proposedBy: "user-2",
          proposedAt: NOW,
        }),
    );
    await mirror(db, false);
    await db.transaction((q) => syncSessionMirrorProvidersSteps(q, ["linear"], NOW));
    const { question } = await askPg(
      db,
      { itemId: item.id, sessionId: item.sessionId, runId: null },
      "agent",
      "Which way?",
      { now: NOW },
    );
    await seed(db, (q) =>
      q.orm
        .update(q.t.sessionMirrorEvent)
        .set({ deliveredAt: NOW, outcome: "failed", attempts: 10, lastError: "Unavailable" })
        .where(eq(q.t.sessionMirrorEvent.eventId, `question:${question.id}:opened`)),
    );
    const warnings = async () =>
      (await readAlerts(db, NOW)).filter((alert) => alert.id === "question_not_delivered");
    expect(await warnings()).toHaveLength(0);
    expect((await sessionTimeline(db, item.id)).questions[0]).not.toHaveProperty("undeliveredTo");
    const note = await enqueueOutboxOnce(db, {
      target: "linear",
      op: "activity",
      orderingKey: "ses_7",
      idempotencyKey: "paws-answer:q1",
      about: "answer",
      payload: { kind: "response", body: "Answered in Paws by Sam: left", itemId: item.id },
      now: NOW,
    });
    const thought = await enqueueOutboxOnce(db, {
      target: "linear",
      op: "activity",
      orderingKey: "ses_7",
      idempotencyKey: "thought:1",
      payload: { kind: "thought", body: "Reading the policy", itemId: item.id },
      now: NOW + 1,
    });
    const rows = await listOutbox(db);
    const byId = (id: number) => rows.find((row) => row.id === id);
    expect(byId(note)).toMatchObject({ status: "dropped", error: QUESTIONS_NOT_MIRRORED });
    expect(byId(thought)?.status).toBe("pending");

    expect(await sessionTimeline(db, item.id)).toMatchObject({
      mirrorQuestions: false,
      pawsOnly: false,
    });

    await mirror(db, true);
    expect(await warnings()).toHaveLength(1);
    expect((await sessionTimeline(db, item.id)).questions[0]).toHaveProperty("undeliveredTo");
  } finally {
    await close();
  }
});

test("a workspace admin decides a link ask on work with no source; another member may not", async () => {
  const { db, close } = await tempStore();
  try {
    await workspace(db, ["user-1"]);
    const item = await pawsOnlyItem(db, "native-3");
    const { question } = await openLinkAskPg(db, {
      asker: { itemId: item.id, runId: null, sessionId: item.sessionId },
      kind: "risk",
      head: "7f65200aa",
      link: "https://paws.example/dashboard/issues/native-3#risk",
      detail: "High-risk paths changed: src/auth/session.ts.",
      answerers: [],
      now: NOW,
    });
    const orchestrator = orchestratorFor(db);
    const decide = (userId: string) =>
      handleLinkAskAnswer(
        new Request(`https://paws.example${LINK_ASK_ANSWER_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ questionId: question.id, decision: "approve" }),
        }),
        {
          store: db,
          principal: { workspaceId: "ws", userId },
          sessionIds: [],
          submit: (input) => orchestrator.decideLinkAsk(input),
          now: () => NOW + 5,
        },
      );
    expect((await decide("user-2"))?.status).toBe(403);
    expect((await getQuestion(db, question.id))?.status).toBe("open");
    expect((await decide("user-1"))?.status).toBe(200);
    expect(await getQuestion(db, question.id)).toMatchObject({
      status: "answered",
      answeredBy: "linear-1",
    });
    expect(
      (await listOutbox(db)).filter((row) => row.target === "linear" && row.status === "pending"),
    ).toEqual([]);
    const body = await sessionTimeline(db, item.id);
    expect(body.activities.some((entry) => entry.body.includes("approved the high-risk"))).toBe(
      true,
    );
  } finally {
    await close();
  }
});
