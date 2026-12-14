import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  correctSlackMessageSteps,
  enqueueJobOnceSteps,
  enqueueOutboxOnceSteps,
  insertInboxEvent,
  recordSlackAnswerSteps,
  recordSlackConversationSteps,
  recordSlackQuestionSteps,
  slackQuestionSteps,
  type Db,
} from "../src/db";
import { SLACK_THREAD_JOB, sweepAbandonedSlackQuestions } from "../src/slack";
import { sqlRun, tempStore } from "./pglite";

const HOUR = 60 * 60_000;
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

async function store() {
  const { db, close } = await tempStore();
  cleanup.push(close);
  return db;
}

async function ask(db: Db, ts: string, at: number) {
  const inboxKey = `slack:event:Ev${ts}`;
  const event = { deliveryId: null, sessionId: null, issueId: null, activityId: null };
  await insertInboxEvent(db, {
    ...event,
    dedupeKey: inboxKey,
    source: "webhook",
    action: "other",
    body: null,
    signal: null,
    updatedAtMs: at,
    payload: "{}",
    receivedAt: at,
  });
  return db.transaction(function* (q) {
    const thread = { workspaceId: "w1", teamId: "T1", installGeneration: 1, channelId: "C1" };
    const conversation = yield* recordSlackConversationSteps(
      q,
      { ...thread, threadTs: ts, appId: null, slackUserId: "U1", eventId: `Ev${ts}` },
      at,
    );
    const asked = {
      conversationId: conversation.id,
      workspaceId: "w1",
      slackUserId: "U1",
      ts,
      eventId: `Ev${ts}`,
      inboxKey,
      requestId: `slack-chat-T1-C1-${ts}`,
      text: "why is checkout slow?",
    };
    return (yield* recordSlackQuestionSteps(q, asked, at))!;
  });
}

function queueChat(db: Db, inboxKey: string, runAt: number) {
  const job = { queue: SLACK_THREAD_JOB, jobKey: inboxKey, payload: { dedupeKey: inboxKey } };
  return db.transaction((q) => enqueueJobOnceSteps(q, { ...job, now: runAt }));
}

const state = (db: Db, requestId: string) =>
  db.run((q) => slackQuestionSteps(q, requestId)).then((row) => row?.state);

test("a question with no job and no outbox row closes once it is older than the window", async () => {
  const db = await store();
  const start = Date.now();
  const lost = await ask(db, "1700000000.000100", start);
  expect(await sweepAbandonedSlackQuestions(db, start + HOUR - 1)).toEqual([]);
  expect(await state(db, lost.requestId)).toBe("pending");
  expect(await sweepAbandonedSlackQuestions(db, start + HOUR + 1)).toEqual([lost.id]);
  expect(await state(db, lost.requestId)).toBe("unanswered");
});

test("a backed-off job or an outbox row waiting out a 429 keeps its question pending", async () => {
  const db = await store();
  const start = Date.now();
  const retrying = await ask(db, "1700000000.000200", start);
  const delivering = await ask(db, "1700000000.000300", start);
  const finished = await ask(db, "1700000000.000400", start);
  await queueChat(db, retrying.inboxKey!, start + 3 * HOUR);
  const done = await queueChat(db, finished.inboxKey!, start);
  await db.transaction(function* (q) {
    const { job } = q.t;
    yield* q.exec(q.orm.update(job).set({ status: "done" }).where(eq(job.id, done.id)));
    const row = {
      target: "slack" as const,
      op: "chat.postMessage",
      idempotencyKey: "slack:chat:T1:C1:1700000000.000300",
      notBefore: start + 3 * HOUR,
      now: start,
    };
    const outboxId = yield* enqueueOutboxOnceSteps(q, row);
    const answer = { outboxId, text: "<@U1> hi", invalidatedAt: null };
    yield* recordSlackAnswerSteps(q, delivering, answer, start);
  });
  expect(await sweepAbandonedSlackQuestions(db, start + 2 * HOUR)).toEqual([finished.id]);
  expect(await state(db, retrying.requestId)).toBe("pending");
  expect(await state(db, delivering.requestId)).toBe("pending");
  expect(await state(db, finished.requestId)).toBe("unanswered");
});

test("two concurrent sweeps close a question once", async () => {
  const db = await store();
  const start = Date.now();
  const lost = await ask(db, "1700000000.000500", start);
  const sweeps = await Promise.all([
    sweepAbandonedSlackQuestions(db, start + 2 * HOUR),
    sweepAbandonedSlackQuestions(db, start + 2 * HOUR),
  ]);
  expect(sweeps.flat()).toEqual([lost.id]);
  expect(await state(db, lost.requestId)).toBe("unanswered");
});

test("an edit keeps a channel chat question whole and clips a member question to the legacy limit", async () => {
  const db = await store();
  const start = Date.now();
  const chat = await ask(db, "1700000000.000100", start);
  const member = await ask(db, "1700000001.000100", start);
  await sqlRun(db, "UPDATE slack_message SET actor_kind = 'member' WHERE id = ?", [member.id]);
  const text = "ü".repeat(8_001);
  for (const asked of [chat, member]) {
    const change = {
      kind: "edited" as const,
      slackUserId: "U1",
      text,
      editedTs: "1700000005.000000",
    };
    const input = { conversationId: asked.conversationId, ts: asked.ts!, change };
    await db.transaction((q) => correctSlackMessageSteps(q, input, start + 1));
  }
  const length = async (requestId: string) =>
    (await db.run((q) => slackQuestionSteps(q, requestId)))!.text.length;
  expect(await length(chat.requestId)).toBe(8_001);
  expect(await length(member.requestId)).toBe(8_000);
});
