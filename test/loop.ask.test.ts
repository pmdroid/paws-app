import { afterEach, expect, test } from "bun:test";
import { JOB_KIND } from "../src/core";
import {
  applyWorkItemEvent,
  beginImplementRun,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  listOpenQuestions,
  listOutbox,
  emitJobReady,
  syncSteps,
  type Db,
} from "../src/db";
import { questionEffects } from "../src/loop";
import {
  answerSteps,
  askSteps,
  elicitationBody,
  handoffNote,
  getQuestion,
  type AnswerEffects,
  type QuestionReply,
} from "../src/questions";
import { openQuestionPg } from "./questions";
import { tempStore } from "./pglite";

const open: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

const ask = (
  db: Db,
  ...args: Parameters<typeof askSteps> extends [unknown, ...infer R] ? R : never
) => db.transaction((q) => askSteps(q, ...args));

async function answer(db: Db, message: QuestionReply, effects: AnswerEffects = {}) {
  const outcome = await db.transaction((q) => answerSteps(q, message, effects));
  emitJobReady(db);
  return outcome;
}

test("elicitation keeps select options and a free-text reply", () => {
  const body = elicitationBody("Include archived rows?", "The export is empty today.", ["yes"]);
  expect(body).toContain("Include archived rows?");
  expect(body).toContain("answer in your own words");
  expect(body).not.toContain("- yes");
});

const NOW = 1_700_000_000_000;

test.each([
  [[], "Which outcome?\n\nContext."],
  [
    ["Code"],
    "Which outcome?\n\nContext.\n\nReply with one of the options, or answer in your own words.",
  ],
])("only a question with options asks to reply with one of them", async (options, body) => {
  const { db, asker } = await parked();
  await ask(db, asker, "clarification", "Which outcome?", {
    options,
    context: "Context.",
    now: NOW,
  });
  expect((await listOutbox(db))[0]?.payload).toMatchObject({ body });
});

async function parked() {
  const { db, close } = await tempStore();
  open.push(close);
  const item = await insertQueuedItem(db, {
    id: "ENG-2",
    sessionKey: "ses_1",
    title: "Export rows",
  });
  const { run } = await beginImplementRun(db, item.id, NOW - 10);
  await applyWorkItemEvent(db, item.id, "blocking_question");
  return { db, asker: { itemId: item.id, runId: run.id, sessionId: "ses_1" } };
}

const reply = (body: string, deliveryId = "activity:ans") => ({
  sessionId: "ses_1",
  deliveryId,
  body,
  answeredBy: "human-1",
  now: NOW + 100,
});

const resumes = async (db: Db) =>
  (await listJobs(db)).filter((job) => job.queue === JOB_KIND.resume);

test("a reply pinned to the previous question never answers its replacement", async () => {
  const { db, asker } = await parked();
  const first = await ask(db, asker, "agent", "First question", { now: NOW });
  const second = await ask(db, asker, "agent", "Next question", { now: NOW + 1 });
  const firstReply = {
    ...reply("yes", "activity:first"),
    expectedQuestionId: first.question.id,
  };

  expect((await answer(db, firstReply)).status).toBe("answered");
  expect((await answer(db, firstReply)).status).toBe("duplicate");
  expect((await answer(db, { ...firstReply, deliveryId: "activity:stale" })).status).toBe(
    "unasked",
  );
  expect((await getQuestion(db, second.question.id))?.status).toBe("open");
  expect(
    (
      await answer(db, {
        ...reply("second answer", "activity:second"),
        expectedQuestionId: second.question.id,
      })
    ).status,
  ).toBe("answered");
});

test("an answered agent question restarts the same run with the handoff", async () => {
  const { db, asker } = await parked();
  const asked = await ask(db, asker, "agent", "Include archived rows?", {
    options: ["yes", "no"],
    now: NOW,
  });
  expect((await listOutbox(db)).map((row) => row.idempotencyKey)).toEqual([
    `question:${asked.question.id}`,
  ]);

  const outcome = await answer(
    db,
    reply("parquet, please"),
    questionEffects(db, { now: NOW + 100 }),
  );

  expect(outcome.status).toBe("answered");
  expect((await getWorkItem(db, asker.itemId))?.state).toBe("queued");
  expect(await resumes(db)).toEqual([
    expect.objectContaining({
      jobKey: `resume:answer:${asked.question.id}`,
      status: "pending",
      payload: {
        itemId: asker.itemId,
        runId: asker.runId,
        reason: "answer",
        handoff: handoffNote({
          question: "Include archived rows?",
          answer: "parquet, please",
          options: ["yes", "no"],
        }),
      },
    }),
  ]);
  expect(
    (await answer(db, reply("parquet, please"), questionEffects(db, { now: NOW + 100 }))).status,
  ).toBe("duplicate");
  expect(await resumes(db)).toHaveLength(1);
});

test.each(["clarification", "repository"] as const)(
  "an answered %s question resumes the task like an agent question",
  async (kind) => {
    const { db, asker } = await parked();
    const asked = await ask(db, asker, kind, "Which outcome?", { now: NOW });
    await answer(db, reply("Change the code"), questionEffects(db, { now: NOW + 100 }));
    expect((await getWorkItem(db, asker.itemId))?.state).toBe("queued");
    expect((await resumes(db)).map((job) => job.jobKey)).toEqual([
      `resume:answer:${asked.question.id}`,
    ]);
  },
);

test("a redirecting answer resumes the task without a handoff job", async () => {
  const { db, asker } = await parked();
  await ask(db, asker, "agent", "Include archived rows?", { now: NOW });
  const effects = questionEffects(db, { now: NOW + 100, redirect: true });
  expect((await answer(db, reply("parquet"), effects)).status).toBe("answered");
  expect((await getWorkItem(db, asker.itemId))?.state).toBe("queued");
  expect(await resumes(db)).toHaveLength(1);
});

test("an agent question queued behind another is delivered once that one is answered", async () => {
  const { db, asker } = await parked();
  const waiting = await ask(
    db,
    { ...asker, itemId: "other", runId: null },
    "runner-wait",
    "Move?",
    {
      now: NOW,
    },
  );
  const queued = await ask(db, asker, "agent", "Include archived rows?", { now: NOW + 1 });
  expect(queued.status).toBe("queued");

  const outcome = await answer(db, reply("Keep waiting"), questionEffects(db, { now: NOW + 100 }));

  expect(outcome).toMatchObject({
    status: "answered",
    question: { id: waiting.question.id },
    next: { id: queued.question.id, status: "open" },
  });
  expect((await getWorkItem(db, asker.itemId))?.state).toBe("awaiting_input");
  expect(await resumes(db)).toEqual([]);
  expect((await listOutbox(db)).map((row) => row.idempotencyKey)).toEqual([
    `question:${waiting.question.id}`,
    `question:${queued.question.id}`,
  ]);
});

test("an amended question delivers and keeps the added context and options", async () => {
  const { db, asker } = await parked();
  const asked = await ask(db, asker, "agent", "Include archived rows?", {
    options: ["yes"],
    now: NOW,
    amend: (_q, question) =>
      syncSteps(() => ({
        context: "Saved decision: archive rows stay out",
        options: [...question.options, { label: "Use saved decision", value: "/paws decision 1" }],
      })),
  });
  expect(asked.question).toMatchObject({
    context: "Saved decision: archive rows stay out",
    options: ["yes", { label: "Use saved decision", value: "/paws decision 1" }],
  });
  expect((await listOutbox(db))[0]?.payload).toMatchObject({
    body: elicitationBody("Include archived rows?", "Saved decision: archive rows stay out", [
      "yes",
    ]),
    options: ["yes", { label: "Use saved decision", value: "/paws decision 1" }],
  });
});

test("structured choices persist their values and display their labels", async () => {
  const { db, close } = await tempStore();
  const item = await insertQueuedItem(db, {
    id: "ENG-choices",
    sessionKey: "ses-choices",
    title: "Choose",
  });
  const options = ["Other", { label: "Paws", value: "https://github.com/pmdroid/paws-app" }];
  const question = await openQuestionPg(db, {
    itemId: item.id,
    sessionId: "ses-choices",
    body: "Which?",
    options,
  });
  expect((await getQuestion(db, question.id))?.options).toEqual(options);
  expect((await listOpenQuestions(db))[0]?.options).toEqual(["Other", "Paws"]);
  await close();
});
