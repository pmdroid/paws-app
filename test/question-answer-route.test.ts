import { fixtureRepositoryConfig } from "./fixture-agents";
import { expect, test } from "bun:test";
import { asc, eq } from "drizzle-orm";
import { FakeClock, JOB_KIND } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  applyWorkItemEvent,
  beginImplementRun,
  enqueueJob,
  getWorkItem,
  listJobs,
  type Db,
} from "../src/db";
import { attachOrchestrator } from "../src/loop";
import { QUESTION_ANSWER_PATH, getQuestion, handleQuestionAnswer } from "../src/questions";
import { openLinkAskPg, openQuestionPg } from "./questions";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { sessionTimeline } from "./session-timeline";
import { startTestWork, testIssue } from "./start-work";

const NOW = 1_700_000_000_000;
const OPTIONS = ["Fix the policy", "Add script alias"];
const principal = { workspaceId: "ws", userId: "user-1" };

async function setup(active = true) {
  const { db, close } = await tempStore();
  const item = await startTestWork(db, testIssue("PAS-1003", { title: "Policy" }));
  await beginImplementRun(db, item.id, NOW - 10);
  await applyWorkItemEvent(db, item.id, "blocking_question");
  const question = await openQuestionPg(db, {
    itemId: item.id,
    sessionId: item.sessionId!,
    body: "Which way?",
    options: OPTIONS,
    now: NOW,
  });
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "user-1", githubId: 2, name: "Sam", email: "sam@example.com" }),
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "other", linearOrganizationId: null, name: "Other", createdAt: NOW }),
    ...["ws", "other"].map(
      (workspaceId) => (q: Parameters<Parameters<typeof seed>[1]>[0]) =>
        q.orm.insert(q.t.workspaceMember).values({
          workspaceId,
          userId: "user-1",
          role: "member",
          source: "invite",
          active: active ? 1 : 0,
          checkedAt: NOW,
        }),
    ),
  );
  const clock = new FakeClock(NOW + 1_000);
  const orchestrator = attachOrchestrator({
    readRepositoryConfig: fixtureRepositoryConfig,
    store: db,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    pawsRoot: "/tmp/paws-question-answer-route",
    clock,
  });
  const submit = (body: unknown, workspaceId: string | null = principal.workspaceId) =>
    handleQuestionAnswer(
      new Request(`https://paws.example${QUESTION_ANSWER_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      {
        store: db,
        principal: workspaceId === null ? undefined : { ...principal, workspaceId },
        sessionIds: [],
        submit: (input) => orchestrator.answerFromPaws(input),
        now: () => NOW + 5,
      },
    );
  return { db, close, item, question, orchestrator, submit };
}

const history = (db: Db, itemId: string) =>
  db.run((q) =>
    q.all(
      q.orm
        .select({
          from_state: q.t.workItemEvent.fromState,
          to_state: q.t.workItemEvent.toState,
          event: q.t.workItemEvent.event,
        })
        .from(q.t.workItemEvent)
        .where(eq(q.t.workItemEvent.itemId, itemId))
        .orderBy(asc(q.t.workItemEvent.version)),
    ),
  );

const answerQuestion = (db: Db, id: string) =>
  seed(db, (q) =>
    q.orm.update(q.t.question).set({ status: "answered" }).where(eq(q.t.question.id, id)),
  );

const resumes = async (db: Db): Promise<object[]> =>
  (await listJobs(db))
    .filter((job) => job.queue === JOB_KIND.resume)
    .map((job) => ({ ...(job.payload as object), runId: undefined }));

test.each([false, true])(
  "a Closeout answer with no recovery leaves a timeline note only when idle (pending job = %s)",
  async (pending) => {
    const { db, close, item, question, submit } = await setup();
    try {
      await seed(db, (q) =>
        q.orm
          .update(q.t.question)
          .set({ kind: "closeout-help" })
          .where(eq(q.t.question.id, question.id)),
      );
      if (pending)
        await enqueueJob(db, { queue: JOB_KIND.resume, payload: { itemId: item.id }, now: NOW });
      const body = { questionId: question.id, answer: "Please check again." };
      expect((await submit(body))?.status).toBe(200);
      await submit(body);
      const notes = (await sessionTimeline(db, item.id)).activities.filter((entry) =>
        entry.body.includes("did not resume"),
      );
      expect(notes).toHaveLength(pending ? 0 : 1);
      expect((await getWorkItem(db, item.id))?.state).toBe("awaiting_input");
    } finally {
      await close();
    }
  },
);

test("signed out, another workspace or an answered question are refused", async () => {
  const { db, close, question, submit } = await setup();
  try {
    const body = { questionId: question.id, answer: OPTIONS[0] };
    expect((await submit(body, null))?.status).toBe(401);
    const elsewhere = await submit(body, "other");
    expect(elsewhere?.status).toBe(409);
    expect(await elsewhere?.json()).toEqual({ error: "This question is no longer waiting" });
    await answerQuestion(db, question.id);
    expect((await submit(body))?.status).toBe(409);
    expect(await resumes(db)).toEqual([]);
  } finally {
    await close();
  }
});

test("a non-member gets 403 and an audit row", async () => {
  const { db, close, question, submit } = await setup(false);
  try {
    expect((await submit({ questionId: question.id, answer: OPTIONS[0] }))?.status).toBe(403);
    expect(
      await db.run((q) =>
        q.all(
          q.orm
            .select({
              action: q.t.workspaceAccessAudit.action,
              subject: q.t.workspaceAccessAudit.subject,
            })
            .from(q.t.workspaceAccessAudit)
            .where(eq(q.t.workspaceAccessAudit.action, "question.refused")),
        ),
      ),
    ).toEqual([{ action: "question.refused", subject: "PAS-1003 agent" }]);
    expect((await getQuestion(db, question.id))?.status).toBe("open");
  } finally {
    await close();
  }
});

test("a link ask is answered on the issue page", async () => {
  const { db, close, item, question, submit } = await setup();
  try {
    await answerQuestion(db, question.id);
    const { question: link } = await openLinkAskPg(db, {
      asker: { itemId: item.id, runId: null, sessionId: item.sessionId! },
      kind: "risk",
      head: "7f65200aa",
      link: "https://paws.example/dashboard/issues/PAS-1003#risk",
      detail: "High-risk paths changed: src/auth/session.ts.",
      answerers: ["paws:user-1"],
      now: NOW,
    });
    const response = await submit({ questionId: link.id, answer: "Approve" });
    expect(response?.status).toBe(400);
    expect(await response?.json()).toEqual({ error: "Answer this on the issue page" });
  } finally {
    await close();
  }
});

test("an option answered in Paws restarts the item once", async () => {
  const { db, close, item, question, orchestrator, submit } = await setup();
  try {
    const before = await history(db, item.id);
    const response = await submit({ questionId: question.id, answer: OPTIONS[0] });
    expect(response?.status).toBe(200);
    expect(await getQuestion(db, question.id)).toMatchObject({
      status: "answered",
      answer: OPTIONS[0],
      answeredBy: "paws:user-1",
    });
    const after = await history(db, item.id);
    expect(after.slice(before.length)).toEqual([
      { from_state: "awaiting_input", to_state: "queued", event: "restart" },
    ]);
    expect((await getWorkItem(db, item.id))?.state).toBe("queued");
    const restarted = await resumes(db);
    expect(restarted).toEqual([
      {
        itemId: item.id,
        reason: "answer",
        handoff: expect.stringContaining(
          `Question: Which way?\nOptions: ${JSON.stringify(OPTIONS)}\nAnswer: ${OPTIONS[0]}`,
        ),
        runId: undefined,
      },
    ]);

    const again = await submit({ questionId: question.id, answer: OPTIONS[1] });
    expect(again?.status).toBe(409);
    expect(
      await orchestrator.answerFromPaws({
        questionId: question.id,
        answer: "Add script alias",
        answeredBy: "paws:user-1",
        answeredByName: "Sam",
      }),
    ).toBe("rejected");
    expect(await resumes(db)).toEqual(restarted);
    expect(await history(db, item.id)).toEqual(after);
  } finally {
    await close();
  }
});

test("a refused answer leaves the question open and a corrected answer closes it", async () => {
  const { db, close, question, submit } = await setup();
  try {
    const rejected = await submit({ questionId: question.id, answer: "  " });
    expect(rejected?.status).toBe(400);
    expect((await getQuestion(db, question.id))?.status).toBe("open");
    expect(await resumes(db)).toEqual([]);
    expect((await submit({ questionId: question.id, answer: OPTIONS[0] }))?.status).toBe(200);
    expect(await getQuestion(db, question.id)).toMatchObject({
      status: "answered",
      answer: OPTIONS[0],
    });
    expect(await resumes(db)).toHaveLength(1);
  } finally {
    await close();
  }
});

test("a cancelled question is not answered and nothing restarts", async () => {
  const { db, close, question, submit } = await setup();
  try {
    await seed(db, (q) =>
      q.orm
        .update(q.t.question)
        .set({ cancelledAt: NOW + 2 })
        .where(eq(q.t.question.id, question.id)),
    );
    expect((await submit({ questionId: question.id, answer: OPTIONS[0] }))?.status).toBe(409);
    expect(await resumes(db)).toEqual([]);
  } finally {
    await close();
  }
});

test("two people answering at once answer the question once", async () => {
  const { db, close, question, orchestrator } = await setup();
  try {
    const send = (answer: string, answeredBy: string) =>
      orchestrator.answerFromPaws({
        questionId: question.id,
        answer,
        answeredBy,
        answeredByName: answeredBy,
      });
    const outcomes = await Promise.all([
      send(OPTIONS[1]!, "paws:user-1"),
      send(OPTIONS[0]!, "paws:starter"),
    ]);
    expect(outcomes.toSorted()).toEqual(["answered", "rejected"]);
    const first = outcomes[0] === "answered";
    expect(await getQuestion(db, question.id)).toMatchObject({
      status: "answered",
      answer: OPTIONS[first ? 1 : 0],
      answeredBy: first ? "paws:user-1" : "paws:starter",
    });
    expect(await resumes(db)).toHaveLength(1);
  } finally {
    await close();
  }
});
