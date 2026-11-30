import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { FakeClock, JOB_KIND } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  applyWorkItemEvent,
  beginImplementRun,
  enqueueOutboxOnce,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  listOutbox,
} from "../src/db";
import {
  createInboxStore,
  createIntakePollSource,
  createLinearClient,
  createFakeTracker,
  parseAgentEvent,
  startCatchUpPoller,
  type TrackerAdapter,
} from "../src/linear";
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

async function setup(tracker: TrackerAdapter | null = null) {
  const { db, close } = await tempStore();
  const item = await insertQueuedItem(db, {
    id: "ENG-2",
    sessionKey: "ses_1",
    title: "Export rows",
  });
  await beginImplementRun(db, item.id, NOW - 10);
  await applyWorkItemEvent(db, item.id, "blocking_question");
  const question = await openQuestionPg(db, {
    itemId: item.id,
    sessionId: "ses_1",
    body: "Include archived rows?",
    now: NOW,
  });
  const clock = new FakeClock(NOW + 1_000);
  const outbox = new OutboxDispatcher(db, clock);
  const orchestrator = attachOrchestrator({
    store: db,
    jobs: new JobLoop(db, clock),
    outbox,
    pawsRoot: "/tmp/paws-question-lifecycle",
    tracker,
    clock,
  });
  return { db, close, item, question, orchestrator, outbox };
}

function prompt(createdAt = NOW + 1, id = "answer-1", userId: string | null = "human-1") {
  return parseAgentEvent(
    JSON.stringify({
      type: "AgentSessionEvent",
      action: "prompted",
      webhookTimestamp: NOW + 100,
      agentSession: { id: "ses_1", issue: { id: "iss_1" } },
      agentActivity: {
        id,
        createdAt: new Date(createdAt).toISOString(),
        userId,
        content: { type: "prompt", body: "Yes, include the archived rows" },
      },
    }),
    `delivery:${id}`,
    NOW + 100,
  )!;
}

test("Linear answers preserve their human author through persisted inbox replay", async () => {
  const { db, close, question, orchestrator } = await setup();
  try {
    const inbox = createInboxStore(db);
    const event = prompt();
    expect(event.actorId).toBe("human-1");
    await inbox.commit(event);
    const replayed = (await createInboxStore(db).listUnhandled())[0]!;
    expect(replayed.actorId).toBe("human-1");
    expect(replayed.activityCreatedAtMs).toBe(NOW + 1);
    await orchestrator.onLinearEvent(replayed);
    expect((await getQuestion(db, question.id))?.answeredBy).toBe("human-1");
    expect((await listJobs(db)).filter((job) => job.queue === JOB_KIND.resume)).toHaveLength(1);
    await orchestrator.onLinearEvent(replayed);
    expect((await listJobs(db)).filter((job) => job.queue === JOB_KIND.resume)).toHaveLength(1);
  } finally {
    await close();
  }
});

test.each([NOW - 1, NOW])(
  "an activity at %d cannot answer a question without later creation",
  async (at) => {
    const { db, close, question, orchestrator } = await setup();
    try {
      await orchestrator.onLinearEvent(prompt(at));
      expect((await getQuestion(db, question.id))?.status).toBe("open");
      expect(await listJobs(db)).toHaveLength(0);
    } finally {
      await close();
    }
  },
);

test("an answer racing delivery suppresses the unsent elicitation", async () => {
  const { db, close, question, orchestrator } = await setup();
  try {
    await enqueueOutboxOnce(db, {
      target: "linear",
      op: "elicitation",
      orderingKey: "ses_1",
      idempotencyKey: `ask:${question.id}`,
      payload: {
        sessionId: "ses_1",
        questionId: question.id,
        id: question.id,
        body: question.body,
      },
      now: NOW,
    });
    await orchestrator.onLinearEvent(prompt());
    expect((await getQuestion(db, question.id))?.status).toBe("answered");
    expect((await listOutbox(db))[0]?.status).toBe("dropped");
    expect((await listJobs(db)).filter((job) => job.queue === JOB_KIND.resume)).toHaveLength(1);
  } finally {
    await close();
  }
});

test("an answer aborts an elicitation currently being delivered", async () => {
  const tracker = createFakeTracker();
  let aborted = false;
  tracker.askQuestion = async (_question, options) =>
    new Promise<void>((_resolve, reject) => {
      options?.signal?.addEventListener(
        "abort",
        () => {
          aborted = true;
          reject(new Error("elicitation no longer needed"));
        },
        { once: true },
      );
    });
  const { db, close, question, orchestrator, outbox } = await setup(tracker);
  try {
    await enqueueOutboxOnce(db, {
      target: "linear",
      op: "elicitation",
      orderingKey: "ses_1",
      idempotencyKey: `ask:${question.id}`,
      payload: {
        sessionId: "ses_1",
        questionId: question.id,
        id: question.id,
        body: question.body,
      },
      now: NOW,
    });
    await outbox.tick();
    await orchestrator.onLinearEvent(prompt());
    expect(aborted).toBe(true);
    expect((await getQuestion(db, question.id))?.status).toBe("answered");
    expect((await listOutbox(db))[0]?.status).toBe("dropped");
  } finally {
    await close();
  }
});

test("an activity ID alone does not establish a human respondent", async () => {
  const { db, close, question, orchestrator } = await setup();
  try {
    await orchestrator.onLinearEvent(prompt(NOW + 1, "anonymous-activity", null));
    expect((await getQuestion(db, question.id))?.status).toBe("open");
    expect(await listJobs(db)).toHaveLength(0);
  } finally {
    await close();
  }
});

test("a webhook without an activity creation time cannot answer from delivery time", async () => {
  const { db, close, question, orchestrator } = await setup();
  try {
    await orchestrator.onLinearEvent({ ...prompt(), activityCreatedAtMs: null });
    expect((await getQuestion(db, question.id))?.status).toBe("open");
    expect(await listJobs(db)).toHaveLength(0);
  } finally {
    await close();
  }
});

test("a consumed activity cannot answer the next question in its session", async () => {
  const { db, close, item, question, orchestrator } = await setup();
  try {
    const event = prompt(NOW + 100);
    await orchestrator.onLinearEvent(event);
    await applyWorkItemEvent(db, item.id, "dispatched");
    await applyWorkItemEvent(db, item.id, "blocking_question");
    const next = await openQuestionPg(db, {
      itemId: item.id,
      sessionId: "ses_1",
      body: "Use CSV?",
      now: NOW + 50,
    });
    await orchestrator.onLinearEvent(event);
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
        sessionId: "ses_1",
        body: "Use CSV?",
        now: NOW + 1,
      }),
    ).rejects.toThrow("already has an unanswered question");
    expect((await findOpenQuestion(db, "ses_1"))?.id).toBe(question.id);
  } finally {
    await close();
  }
});

test("a continuation write failure rolls back the answer and state transition", async () => {
  const { db, close, item, question, orchestrator } = await setup();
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
    const error = await orchestrator.onLinearEvent(prompt()).catch((e: unknown) => e);
    expect(String((error as Error).cause)).toContain("resume unavailable");
    expect((await getQuestion(db, question.id))?.status).toBe("open");
    expect((await getWorkItem(db, item.id))?.state).toBe("awaiting_input");
    await seed(db, (q) => q.orm.execute(sql`DROP TRIGGER reject_resume ON job`));
    await orchestrator.onLinearEvent(prompt());
    expect((await getQuestion(db, question.id))?.status).toBe("answered");
  } finally {
    await close();
  }
});

test("a Linear Stop pauses the item with its question open, and a reply restarts it", async () => {
  const { db, close, item, question, orchestrator } = await setup(createFakeTracker([]));
  try {
    await orchestrator.onLinearEvent({ ...prompt(), body: null, signal: "stop" });
    expect((await getWorkItem(db, item.id))?.state).toBe("paused");
    expect((await getQuestion(db, question.id))?.status).toBe("open");
    expect((await listOutbox(db)).map((row) => (row.payload as { body?: string }).body)).toContain(
      "Paused. Reply here or re-delegate to continue.",
    );

    await orchestrator.onLinearEvent(prompt(NOW + 500, "reply-1"));
    expect((await getWorkItem(db, item.id))?.state).toBe("queued");
    expect((await getQuestion(db, question.id))?.answer).toBeNull();
    expect(await findOpenQuestion(db, "ses_1")).toBeNull();
    const resume = (await listJobs(db)).filter((job) => job.queue === JOB_KIND.resume);
    expect(resume).toHaveLength(1);
    expect(resume[0]!.payload).toMatchObject({
      reason: "follow_up",
      handoff: expect.stringContaining("Yes, include the archived rows"),
    });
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

test("a polled prompt reaches answer delivery with normalized actor and creation time", async () => {
  const { db, close, question, orchestrator } = await setup();
  const inbox = createInboxStore(db);
  const delivered = Promise.withResolvers<void>();
  let wake = () => {};
  const poller = startCatchUpPoller({
    source: createIntakePollSource(
      {
        async query() {
          return {
            viewer: { id: "token-owner" },
            agentActivities: {
              nodes: [
                {
                  id: "polled-answer",
                  createdAt: new Date(NOW + 1).toISOString(),
                  updatedAt: new Date(NOW + 100).toISOString(),
                  user: { id: "human-1" },
                  agentSession: { id: "ses_1", issue: { id: "iss_1" } },
                  content: { type: "prompt", body: "Yes" },
                },
              ],
            },
          };
        },
      },
      { teamId: "ENG" },
    ),
    store: inbox,
    sleeper: {
      wait: () =>
        new Promise<void>((resolve) => {
          wake = resolve;
        }),
      wake: () => wake(),
    },
    now: () => NOW + 1_000,
    async onEvent(event) {
      try {
        expect(event.actorId).toBe("human-1");
        expect(event.activityCreatedAtMs).toBe(NOW + 1);
        await orchestrator.onLinearEvent(event);
        delivered.resolve();
      } catch (error) {
        delivered.reject(error);
        throw error;
      }
    },
  });
  try {
    await delivered.promise;
    expect((await getQuestion(db, question.id))?.answeredBy).toBe("human-1");
    expect((await getQuestion(db, question.id))?.answer).toBe("Yes");
  } finally {
    poller.stop();
    await poller.settled;
    await close();
  }
});

test("a runner wait asked before a restart is answered by the next process without a resume", async () => {
  const { db, close, item, question, orchestrator } = await setup();
  try {
    await db.transaction((q) =>
      answerQuestionSteps(q, question.id, { answer: "No", answeredBy: "human-1", now: NOW }),
    );
    await applyWorkItemEvent(db, item.id, "answer_received");
    const runId = (await getWorkItem(db, item.id))!.currentRunId;
    const wait = await db.transaction((q) =>
      askSteps(
        q,
        { itemId: item.id, runId, sessionId: "ses_1" },
        "runner-wait",
        "Move the task to another runner, or keep waiting?",
        { options: ["Move to another runner", "Keep waiting"], now: NOW },
      ),
    );
    expect(wait.status).toBe("asked");
    await orchestrator.onLinearEvent(prompt(NOW + 1, "keep-waiting"));
    expect(await getQuestion(db, wait.question.id)).toMatchObject({
      status: "answered",
      answeredBy: "human-1",
    });
    expect((await listJobs(db)).filter((job) => job.queue === JOB_KIND.resume)).toHaveLength(0);
  } finally {
    await close();
  }
});

test("a reply to the review wait question restarts the item that waits in the merge queue", async () => {
  const { db, close } = await tempStore();
  try {
    const item = await insertQueuedItem(db, { id: "ENG-3", sessionKey: "ses_1", title: "Rows" });
    const { run } = await beginImplementRun(db, item.id, NOW - 10);
    await applyWorkItemEvent(db, item.id, "closeout_accepted");
    const asked = await db.transaction((q) =>
      askSteps(
        q,
        { itemId: item.id, runId: run.id, sessionId: "ses_1" },
        "ci-help",
        "https://github.com/acme/app/pull/1 has waited 24 hours for a review.",
        { reason: MERGE_REVIEW_REASON, now: NOW },
      ),
    );
    const clock = new FakeClock(NOW + 1_000);
    const orchestrator = attachOrchestrator({
      store: db,
      jobs: new JobLoop(db, clock),
      outbox: new OutboxDispatcher(db, clock),
      pawsRoot: "/tmp/paws-question-lifecycle",
      tracker: null,
      clock,
    });
    await orchestrator.onLinearEvent(prompt(NOW + 1, "review-guidance"));
    expect((await getQuestion(db, asked.question.id))?.status).toBe("answered");
    expect((await getWorkItem(db, item.id))?.state).toBe("queued");
    expect((await listJobs(db)).filter((job) => job.queue === JOB_KIND.resume)).toHaveLength(1);
  } finally {
    await close();
  }
});
