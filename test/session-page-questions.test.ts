import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { FakeClock, JOB_KIND } from "../src/core";
import {
  JobLoop,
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
  updateSettingSectionsSteps,
  type Db,
} from "../src/db";
import { attachOrchestrator } from "../src/loop";
import {
  LINK_ASK_ANSWER_PATH,
  QUESTION_ANSWER_PATH,
  SESSION_TIMELINE_PATH,
  getQuestion,
  handleLinkAskAnswer,
  handleQuestionAnswer,
  handleSessionTimeline,
  type SessionTimeline,
} from "../src/questions";
import { openLinkAskPg, openQuestionPg } from "./questions";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const NOW = 1_700_000_000_000;
const principal = { workspaceId: "ws", userId: "user-2" };

/** A workspace with two members, Sam and Pat. */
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

/** Work with no source: no Linear issue and no Linear session, only its Paws session. */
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
    store: db,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    pawsRoot: "/tmp/paws-session-page-questions",
    tracker: null,
    clock,
  });
}

const timeline = async (db: Db, itemId: string, sessionIds: readonly string[] = []) =>
  handleSessionTimeline(
    new Request(`https://paws.example${SESSION_TIMELINE_PATH}?item=${itemId}`),
    { store: db, principal, sessionIds },
  );

const mirror = (db: Db, on: boolean) =>
  db.run((q) =>
    updateSettingSectionsSteps(q, ["linear_session"], (stored) => ({
      ...stored,
      linear_session: { mirror_questions: on },
    })),
  );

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

    const read = await timeline(db, item.id);
    expect(read?.status).toBe(200);
    const body = (await read!.json()) as SessionTimeline;
    expect(body).toMatchObject({
      itemId: item.id,
      sessionId: item.sessionId,
      pawsOnly: true,
      mirrorQuestions: false,
      openQuestionId: null,
    });
    expect(body.questions).toEqual([
      expect.objectContaining({
        id: question.id,
        status: "answered",
        answer: "Yes",
        answeredBy: "linear-2",
        answeredByName: "Pat",
        answerable: false,
      }),
    ]);
  } finally {
    await close();
  }
});

test("with the mirror off a question stays out of Linear and other activity still goes", async () => {
  const { db, close } = await tempStore();
  try {
    await workspace(db);
    const item = await insertQueuedItem(db, { id: "PAS-7", sessionKey: "ses_7", title: "Policy" });
    await mirror(db, false);
    const elicitation = await enqueueOutboxOnce(db, {
      target: "linear",
      op: "elicitation",
      orderingKey: "ses_7",
      idempotencyKey: "elicitation:q1",
      payload: { sessionId: "ses_7", itemId: item.id, body: "Which way?" },
      now: NOW,
    });
    const note = await enqueueOutboxOnce(db, {
      target: "linear",
      op: "activity",
      orderingKey: "ses_7",
      idempotencyKey: "paws-answer:q1",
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
    expect(byId(elicitation)).toMatchObject({ status: "dropped", error: QUESTIONS_NOT_MIRRORED });
    expect(byId(note)).toMatchObject({ status: "dropped", error: QUESTIONS_NOT_MIRRORED });
    expect(byId(thought)?.status).toBe("pending");

    expect((await timeline(db, item.id, ["ses_other"]))?.status).toBe(404);
    const read = await timeline(db, item.id, ["ses_7"]);
    const body = (await read!.json()) as SessionTimeline;
    expect(body.mirrorQuestions).toBe(false);
    expect(body.pawsOnly).toBe(false);
    expect(body.activities.map((entry) => ({ kind: entry.kind, body: entry.body }))).toEqual([
      { kind: "thought", body: "Reading the policy" },
    ]);

    await mirror(db, true);
    const mirrored = await enqueueOutboxOnce(db, {
      target: "linear",
      op: "elicitation",
      orderingKey: "ses_7",
      idempotencyKey: "elicitation:q2",
      payload: { sessionId: "ses_7", itemId: item.id, body: "Which way now?" },
      now: NOW + 2,
    });
    expect((await listOutbox(db)).find((row) => row.id === mirrored)?.status).toBe("pending");
  } finally {
    await close();
  }
});

test("the session page needs a signed-in member and names an item", async () => {
  const { db, close } = await tempStore();
  try {
    await workspace(db);
    const item = await pawsOnlyItem(db, "native-2");
    const signedOut = await handleSessionTimeline(
      new Request(`https://paws.example${SESSION_TIMELINE_PATH}?item=${item.id}`),
      { store: db, principal: undefined, sessionIds: undefined },
    );
    expect(signedOut?.status).toBe(401);
    const missing = await handleSessionTimeline(
      new Request(`https://paws.example${SESSION_TIMELINE_PATH}`),
      { store: db, principal, sessionIds: [] },
    );
    expect(missing?.status).toBe(400);
    expect((await timeline(db, "nothing"))?.status).toBe(404);
    const stranger = await handleSessionTimeline(
      new Request(`https://paws.example${SESSION_TIMELINE_PATH}?item=${item.id}`),
      { store: db, principal: { workspaceId: "ws", userId: "user-9" }, sessionIds: [] },
    );
    expect(stranger?.status).toBe(404);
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
    const body = (await (await timeline(db, item.id))!.json()) as SessionTimeline;
    expect(body.activities.some((entry) => entry.body.includes("approved the high-risk"))).toBe(
      true,
    );
  } finally {
    await close();
  }
});
