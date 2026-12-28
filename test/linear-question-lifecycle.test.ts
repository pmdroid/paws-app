import { fixtureRepositoryConfig } from "./fixture-agents";
import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { FakeClock, JOB_KIND } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  applyWorkCommand,
  applyWorkItemEvent,
  beginImplementRun,
  getWorkItem,
  listJobs,
  type Db,
} from "../src/db";
import { createIntakePollSource, createLinearClient } from "../packages/plugin-linear/src/linear";
import { attachOrchestrator } from "../src/loop";
import { MERGE_REVIEW_REASON } from "../src/merge";
import {
  answerQuestionSteps,
  askSteps,
  findOpenQuestion,
  getQuestion,
  handoffNote,
} from "../src/questions";
import { openQuestionPg } from "./questions";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { startTestWork, testIssue } from "./start-work";

const NOW = 1_700_000_000_000;

test("question handoff preserves selection labels and their values for freeform interpretation", () => {
  const handoff = handoffNote({
    question: "Which repository?\n\nThe change needs shared types.",
    options: [{ label: "Shared library", value: "https://github.com/acme/shared" }],
    answer: "The library, please",
  });
  expect(handoff).toContain("The change needs shared types.");
  expect(handoff).toContain("Shared library");
  expect(handoff).toContain("https://github.com/acme/shared");
  expect(handoff).toContain("The library, please");
});

function attach(db: Db) {
  const clock = new FakeClock(NOW + 1_000);
  return attachOrchestrator({
    readRepositoryConfig: fixtureRepositoryConfig,
    store: db,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    pawsRoot: "/tmp/paws-question-lifecycle",
    clock,
  });
}

async function setup() {
  const { db, close } = await tempStore();
  const item = await startTestWork(db, testIssue("ENG-2", { title: "Export rows" }));
  await beginImplementRun(db, item.id, NOW - 10);
  await applyWorkItemEvent(db, item.id, "blocking_question");
  const question = await openQuestionPg(db, {
    itemId: item.id,
    sessionId: item.sessionId,
    body: "Include archived rows?",
    now: NOW,
  });
  const orchestrator = attach(db);
  const answer = (questionId = question.id, text = "Yes, include the archived rows") =>
    orchestrator.answerFromPaws({
      questionId,
      answer: text,
      answeredBy: "human-1",
      answeredByName: "Ada",
    });
  return { db, close, item, question, orchestrator, answer };
}

const resumes = async (db: Db) =>
  (await listJobs(db)).filter((job) => job.queue === JOB_KIND.resume);

test("an answer keeps its human author and resumes the work once, also when sent again", async () => {
  const { db, close, question, answer } = await setup();
  try {
    expect(await answer()).toBe("answered");
    expect(await getQuestion(db, question.id)).toMatchObject({
      status: "answered",
      answer: "Yes, include the archived rows",
      answeredBy: "human-1",
    });
    expect(await resumes(db)).toHaveLength(1);
    expect(await answer()).toBe("rejected");
    expect(await resumes(db)).toHaveLength(1);
  } finally {
    await close();
  }
});

test("an answer sent again cannot answer the next question in its session", async () => {
  const { db, close, item, question, answer } = await setup();
  try {
    expect(await answer()).toBe("answered");
    await applyWorkItemEvent(db, item.id, "dispatched");
    await applyWorkItemEvent(db, item.id, "blocking_question");
    const next = await openQuestionPg(db, {
      itemId: item.id,
      sessionId: item.sessionId,
      body: "Use CSV?",
      now: NOW + 50,
    });
    expect(await answer()).toBe("rejected");
    expect((await getQuestion(db, question.id))?.status).toBe("answered");
    expect((await getQuestion(db, next.id))?.status).toBe("open");
  } finally {
    await close();
  }
});

test("only one blocking question may be open on a session", async () => {
  const { db, close, item, question } = await setup();
  try {
    await expect(
      openQuestionPg(db, {
        itemId: item.id,
        sessionId: item.sessionId,
        body: "Use CSV?",
        now: NOW + 1,
      }),
    ).rejects.toThrow("already has an unanswered question");
    expect((await findOpenQuestion(db, item.sessionId))?.id).toBe(question.id);
  } finally {
    await close();
  }
});

test("a continuation write failure rolls back the answer and state transition", async () => {
  const { db, close, item, question, answer } = await setup();
  try {
    await seed(
      db,
      (q) =>
        q.orm.execute(
          sql`CREATE FUNCTION reject_resume() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'resume unavailable'; END $$ LANGUAGE plpgsql`,
        ),
      (q) =>
        q.orm.execute(
          sql`CREATE TRIGGER reject_resume BEFORE INSERT ON job FOR EACH ROW WHEN (NEW.queue = 'run.resume') EXECUTE FUNCTION reject_resume()`,
        ),
    );
    const error = await answer().catch((e: unknown) => e);
    expect(String((error as Error).cause)).toContain("resume unavailable");
    expect((await getQuestion(db, question.id))?.status).toBe("open");
    expect((await getWorkItem(db, item.id))?.state).toBe("awaiting_input");
    await seed(db, (q) => q.orm.execute(sql`DROP TRIGGER reject_resume ON job`));
    expect(await answer()).toBe("answered");
    expect((await getQuestion(db, question.id))?.status).toBe("answered");
  } finally {
    await close();
  }
});

test("Stop ends work that waits on a question, and a late answer restarts nothing", async () => {
  const { db, close, item, question, orchestrator, answer } = await setup();
  try {
    await applyWorkCommand(
      db,
      { type: "stop", source: "dashboard", itemId: item.id, requestedAt: NOW + 1 },
      NOW + 1,
    );
    await orchestrator.interruptItem(item.id);
    expect((await getWorkItem(db, item.id))?.state).toBe("cancelled");
    expect((await getQuestion(db, question.id))?.status).toBe("cancelled");
    expect(await findOpenQuestion(db, item.sessionId)).toBeNull();

    expect(await answer()).toBe("rejected");
    expect((await getWorkItem(db, item.id))?.state).toBe("cancelled");
    expect((await getQuestion(db, question.id))?.answer).toBeNull();
    expect(await resumes(db)).toHaveLength(0);
  } finally {
    await close();
  }
});

test("polling keeps activity creation and human identity distinct from viewer and update time", async () => {
  const client = createLinearClient({
    auth: {
      hasToken: async () => true,
      ensureFresh: async () => "fixture-token",
      forceRefresh: async () => "fixture-token",
    },
    fetch: async (_url, options) => {
      const query = JSON.parse(String(options?.body)).query as string;
      expect(query).toContain("createdAt");
      expect(query).toContain("user { id }");
      return Response.json({
        data: {
          viewer: { id: "token-owner" },
          agentActivities: {
            nodes: [
              {
                id: "answer-1",
                createdAt: new Date(NOW - 10).toISOString(),
                updatedAt: new Date(NOW + 10).toISOString(),
                user: { id: "human-1" },
                agentSession: { id: "ses_1", issue: { id: "iss_1" } },
                content: { type: "prompt", body: "Yes" },
              },
            ],
          },
        },
      });
    },
  });
  const page = await createIntakePollSource(client, { teamId: "ENG" }).poll(NOW - 100);
  expect(page.activities[0]).toMatchObject({
    actorId: "human-1",
    activityCreatedAtMs: NOW - 10,
    updatedAtMs: NOW + 10,
  });
});

test("a runner wait asked before a restart is answered by the next process without a resume", async () => {
  const { db, close, item, question, answer } = await setup();
  try {
    await db.transaction((q) =>
      answerQuestionSteps(q, question.id, { answer: "No", answeredBy: "human-1", now: NOW }),
    );
    await applyWorkItemEvent(db, item.id, "answer_received");
    const runId = (await getWorkItem(db, item.id))!.currentRunId;
    const wait = await db.transaction((q) =>
      askSteps(
        q,
        { itemId: item.id, runId, sessionId: item.sessionId },
        "runner-wait",
        "Move the task to another runner, or keep waiting?",
        { options: ["Move to another runner", "Keep waiting"], now: NOW },
      ),
    );
    expect(wait.status).toBe("asked");
    expect(await answer(wait.question.id, "Keep waiting")).toBe("answered");
    expect(await getQuestion(db, wait.question.id)).toMatchObject({
      status: "answered",
      answeredBy: "human-1",
    });
    expect(await resumes(db)).toHaveLength(0);
  } finally {
    await close();
  }
});

test("a reply to the review wait question restarts the item that waits in the merge queue", async () => {
  const { db, close } = await tempStore();
  try {
    const item = await startTestWork(db, testIssue("ENG-3", { title: "Rows" }));
    const { run } = await beginImplementRun(db, item.id, NOW - 10);
    await applyWorkItemEvent(db, item.id, "closeout_accepted");
    const asked = await db.transaction((q) =>
      askSteps(
        q,
        { itemId: item.id, runId: run.id, sessionId: item.sessionId },
        "ci-help",
        "https://github.com/acme/app/pull/1 has waited 24 hours for a review.",
        { reason: MERGE_REVIEW_REASON, now: NOW },
      ),
    );
    expect(
      await attach(db).answerFromPaws({
        questionId: asked.question.id,
        answer: "Ada reviews it tomorrow, use shorter names until then",
        answeredBy: "human-1",
        answeredByName: "Ada",
      }),
    ).toBe("answered");
    expect((await getQuestion(db, asked.question.id))?.status).toBe("answered");
    expect((await getWorkItem(db, item.id))?.state).toBe("queued");
    expect(await resumes(db)).toHaveLength(1);
  } finally {
    await close();
  }
});
