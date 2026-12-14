import { and, desc, eq, inArray, isNotNull, isNull, lt, max, ne, notExists, or } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Q, Steps } from "./db";
import { ulid } from "../core";
import { jsonField } from "./json-text";
import type { slackMessage } from "./schema-pg";

export type SlackMessage = typeof slackMessage.$inferSelect;

const HISTORY_ROWS = 200;
const SLACK_TS = /^\d{9,12}\.\d{6}$/;
const tsValue = (ts: string) => BigInt(ts.replace(".", ""));

function* nextSeqSteps(q: Q, conversationId: string): Steps<number> {
  const { slackConversation, slackMessage } = q.t;
  yield* q.exec(
    q.orm
      .select({ id: slackConversation.id })
      .from(slackConversation)
      .where(eq(slackConversation.id, conversationId))
      .for("update"),
  );
  const row = yield* q.one(
    q.orm
      .select({ seq: max(slackMessage.seq) })
      .from(slackMessage)
      .where(eq(slackMessage.conversationId, conversationId)),
  );
  return (row?.seq ?? 0) + 1;
}

function* insertSteps(
  q: Q,
  values: Omit<SlackMessage, "id" | "seq" | "editedTs" | "deletedAt" | "updatedAt" | "sources"> & {
    sources?: string[];
  },
): Steps<SlackMessage | null> {
  const { slackMessage } = q.t;
  const seq = yield* nextSeqSteps(q, values.conversationId);
  const id = ulid(values.createdAt);
  const inserted = yield* q.all(
    q.orm
      .insert(slackMessage)
      .values({ ...values, id, seq, updatedAt: values.createdAt })
      .onConflictDoNothing()
      .returning(),
  );
  return inserted[0] ?? null;
}

export function* recordSlackQuestionSteps(
  q: Q,
  input: {
    conversationId: string;
    workspaceId: string;
    slackUserId: string;
    ts: string;
    eventId: string;
    inboxKey: string;
    requestId: string;
    text: string;
  },
  now: number,
): Steps<SlackMessage | null> {
  return yield* insertSteps(q, {
    ...input,
    kind: "question",
    actorKind: "slack_channel",
    outboxId: null,
    replyTo: null,
    invalidatedAt: null,
    state: "pending",
    createdAt: now,
  });
}

export function* recordSlackAnswerSteps(
  q: Q,
  question: SlackMessage,
  answer: { outboxId: number; text: string; invalidatedAt: number | null; sources?: string[] },
  now: number,
): Steps<SlackMessage | null> {
  const { conversationId, workspaceId, slackUserId, requestId } = question;
  return yield* insertSteps(q, {
    ...{ conversationId, workspaceId, slackUserId, requestId, ...answer },
    kind: "answer",
    actorKind: "paws",
    ts: null,
    eventId: null,
    inboxKey: null,
    replyTo: question.id,
    state: "delivering",
    createdAt: now,
  });
}

export function* slackQuestionSteps(q: Q, requestId: string): Steps<SlackMessage | null> {
  const { slackMessage } = q.t;
  const row = yield* q.one(
    q.orm
      .select()
      .from(slackMessage)
      .where(and(eq(slackMessage.kind, "question"), eq(slackMessage.requestId, requestId))),
  );
  return row ?? null;
}

// True when the question an answer replies to was edited or deleted in Slack after the
// answer was generated: the answer no longer fits it, so the outbox row must not post it.
// An outbox row without an answer row is not tracked.
export function* slackAnswerWithdrawnSteps(q: Q, outboxId: number): Steps<boolean> {
  const { slackMessage } = q.t;
  const answer = yield* q.one(
    q.orm
      .select({ replyTo: slackMessage.replyTo, invalidatedAt: slackMessage.invalidatedAt })
      .from(slackMessage)
      .where(and(eq(slackMessage.outboxId, outboxId), eq(slackMessage.kind, "answer"))),
  );
  if (!answer?.replyTo) return false;
  if (answer.invalidatedAt !== null) return true;
  const question = yield* q.one(
    q.orm
      .select({ deletedAt: slackMessage.deletedAt })
      .from(slackMessage)
      .where(eq(slackMessage.id, answer.replyTo)),
  );
  return !question || question.deletedAt !== null;
}

export function* closeSlackQuestionSteps(q: Q, id: string, now: number): Steps<void> {
  const { slackMessage } = q.t;
  yield* q.exec(
    q.orm
      .update(slackMessage)
      .set({ state: "unanswered", updatedAt: now })
      .where(and(eq(slackMessage.id, id), eq(slackMessage.state, "pending"))),
  );
}

export function* closeAbandonedSlackQuestionsSteps(
  q: Q,
  input: { queue: string; cutoff: number },
  now: number,
): Steps<string[]> {
  const { slackMessage, job, outbox } = q.t;
  const answer = alias(slackMessage, "abandoned_answer");
  const liveJob = q.orm
    .select({ id: job.id })
    .from(job)
    .where(
      and(
        eq(job.queue, input.queue),
        inArray(job.status, ["pending", "running"]),
        eq(jsonField(job.payload, "dedupeKey"), slackMessage.inboxKey),
      ),
    );
  const liveOutbox = q.orm
    .select({ id: outbox.id })
    .from(answer)
    .innerJoin(outbox, eq(outbox.id, answer.outboxId))
    .where(and(eq(answer.replyTo, slackMessage.id), eq(outbox.status, "pending")));
  const closed = yield* q.all(
    q.orm
      .update(slackMessage)
      .set({ state: "unanswered", updatedAt: now })
      .where(
        and(
          eq(slackMessage.kind, "question"),
          eq(slackMessage.state, "pending"),
          lt(slackMessage.createdAt, input.cutoff),
          notExists(liveJob),
          notExists(liveOutbox),
        ),
      )
      .returning({ id: slackMessage.id }),
  );
  return closed.map((row) => row.id);
}

type SlackDeliveryOutcome = "sent" | "unknown" | "withheld" | "refused";

const ANSWER_STATE: Record<SlackDeliveryOutcome, string> = {
  sent: "confirmed",
  unknown: "uncertain",
  withheld: "withheld",
  refused: "failed",
};

export function* settleSlackMessagesSteps(
  q: Q,
  outboxId: number,
  outcome: { kind: SlackDeliveryOutcome; ts?: string },
  now: number,
): Steps<void> {
  const { slackMessage } = q.t;
  const sent = outcome.kind === "sent";
  const ts = sent && outcome.ts && SLACK_TS.test(outcome.ts) ? outcome.ts : null;
  const answers = yield* q.all(
    q.orm
      .update(slackMessage)
      .set({ state: ANSWER_STATE[outcome.kind], ...(ts ? { ts } : {}), updatedAt: now })
      .where(and(eq(slackMessage.outboxId, outboxId), eq(slackMessage.state, "delivering")))
      .returning({
        kind: slackMessage.kind,
        replyTo: slackMessage.replyTo,
        requestId: slackMessage.requestId,
      }),
  );
  // A channel chat answer's notes become readable once Slack confirms the answer; a failed,
  // withheld or uncertain send leaves them hidden for good.
  const delivered = sent ? answers.filter((row) => row.kind === "answer") : [];
  if (delivered.length) {
    const note = q.t.slackThreadNote;
    const requestIds = delivered.map((row) => row.requestId);
    yield* q.exec(
      q.orm
        .update(note)
        .set({ deliveredAt: now })
        .where(
          and(
            inArray(note.requestId, requestIds),
            isNotNull(note.authorSlackUserId),
            isNull(note.deliveredAt),
          ),
        ),
    );
  }
  // Only an answer settles its question; a scheduled follow-up leaves it alone.
  for (const { kind, replyTo } of answers)
    if (replyTo && kind === "answer")
      yield* q.exec(
        q.orm
          .update(slackMessage)
          .set({ state: sent ? "answered" : "unanswered", updatedAt: now })
          .where(
            and(
              eq(slackMessage.id, replyTo),
              eq(slackMessage.state, "pending"),
              isNull(slackMessage.deletedAt),
            ),
          ),
      );
}

// Records a member reply or a scheduled follow-up from the outbox row that carries it, in
// that row's current state: a row that already settled is recorded as settled, so a retry
// that finds the reply enqueued by an earlier attempt leaves one record, never "delivering".
export function* recordSlackReplySteps(
  q: Q,
  input: {
    conversationId: string;
    workspaceId: string;
    slackUserId: string;
    actorKind: "member" | "schedule";
    requestId: string;
    questionRequestId: string;
    questionTs: string;
    idempotencyKey: string;
  },
  now: number,
): Steps<void> {
  const { outbox, slackMessage } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        id: outbox.id,
        status: outbox.status,
        externalId: outbox.externalId,
        payload: outbox.payload,
      })
      .from(outbox)
      .where(eq(outbox.idempotencyKey, input.idempotencyKey))
      // Held until the record exists, so a delivery that settles meanwhile waits and then
      // finds the record to settle.
      .for("update"),
  );
  if (!row) return;
  const kind = input.actorKind === "member" ? "answer" : "follow_up";
  const recorded = yield* q.one(
    q.orm
      .select({ id: slackMessage.id })
      .from(slackMessage)
      .where(and(eq(slackMessage.kind, kind), eq(slackMessage.requestId, input.requestId))),
  );
  if (recorded) return;
  const payload = row.payload as { question?: unknown; text?: unknown };
  const { conversationId, workspaceId, slackUserId } = input;
  let question = yield* slackQuestionSteps(q, input.questionRequestId);
  if (!question && input.actorKind === "member")
    question = yield* insertSteps(q, {
      ...{ conversationId, workspaceId, slackUserId, requestId: input.questionRequestId },
      kind: "question",
      actorKind: "member",
      ts: input.questionTs,
      eventId: null,
      inboxKey: null,
      outboxId: null,
      replyTo: null,
      invalidatedAt: null,
      state: "pending",
      text: typeof payload.question === "string" ? payload.question : "",
      createdAt: now,
    });
  if (question && question.conversationId !== conversationId) question = null;
  const sent = row.status === "sent";
  const settled = row.status !== "pending";
  const outcome = sent ? "sent" : (row.externalId as SlackDeliveryOutcome | null);
  const state = settled ? (ANSWER_STATE[outcome ?? "refused"] ?? "failed") : "delivering";
  yield* insertSteps(q, {
    ...{ conversationId, workspaceId, slackUserId, requestId: input.requestId },
    kind,
    actorKind: input.actorKind === "member" ? "paws" : "schedule",
    ts: sent && row.externalId && SLACK_TS.test(row.externalId) ? row.externalId : null,
    eventId: null,
    inboxKey: null,
    outboxId: row.id,
    replyTo: question?.id ?? null,
    invalidatedAt: null,
    state,
    text: typeof payload.text === "string" ? payload.text : "",
    createdAt: now,
  });
  if (settled && question && kind === "answer")
    yield* q.exec(
      q.orm
        .update(slackMessage)
        .set({ state: sent ? "answered" : "unanswered", updatedAt: now })
        .where(and(eq(slackMessage.id, question.id), eq(slackMessage.state, "pending"))),
    );
}

// Request IDs among these whose recorded reply Slack hasn't confirmed, or that was edited
// away or deleted since. A request without a recorded reply predates the records and is
// not listed.
export function* unconfirmedSlackRepliesSteps(
  q: Q,
  requestIds: readonly string[],
): Steps<Set<string>> {
  const { slackMessage } = q.t;
  if (!requestIds.length) return new Set();
  const rows = yield* q.all(
    q.orm
      .select()
      .from(slackMessage)
      .where(
        and(
          inArray(slackMessage.requestId, [...new Set(requestIds)]),
          ne(slackMessage.kind, "question"),
        ),
      ),
  );
  const shareable = (row: SlackMessage) =>
    row.state === "confirmed" && row.invalidatedAt === null && row.deletedAt === null;
  return new Set(rows.filter((row) => !shareable(row)).map((row) => row.requestId));
}

// The conversation's records accepted before the question at beforeSeq, oldest first. A
// question's seq is its turn's cutoff, so a retry or a delayed job reads the same window.
export function* slackHistorySteps(
  q: Q,
  conversationId: string,
  beforeSeq: number,
): Steps<SlackMessage[]> {
  const { slackMessage } = q.t;
  // Member questions, their answers and scheduled follow-ups are private to the member's
  // permissions: channel chat never reads them, and they never take its history rows.
  const asker = alias(slackMessage, "channel_question");
  const channelQuestions = q.orm
    .select({ id: asker.id })
    .from(asker)
    .where(and(eq(asker.kind, "question"), eq(asker.actorKind, "slack_channel")));
  const where = and(
    eq(slackMessage.conversationId, conversationId),
    lt(slackMessage.seq, beforeSeq),
    isNull(slackMessage.deletedAt),
    or(
      and(eq(slackMessage.kind, "question"), eq(slackMessage.actorKind, "slack_channel")),
      and(eq(slackMessage.kind, "answer"), inArray(slackMessage.replyTo, channelQuestions)),
    ),
  );
  const latest = yield* q.all(
    q.orm
      .select()
      .from(slackMessage)
      .where(where)
      .orderBy(desc(slackMessage.seq))
      .limit(HISTORY_ROWS),
  );
  return latest.reverse();
}

// Channel chat keeps a question's whole text; the older member paths keep their limit.
const editedText = (message: SlackMessage, text: string) =>
  message.actorKind === "slack_channel" ? text : text.slice(0, 8_000);

export function* correctSlackMessageSteps(
  q: Q,
  input: {
    conversationId: string;
    ts: string;
    change:
      | { kind: "edited"; slackUserId: string; text: string; editedTs: string }
      | { kind: "deleted" };
  },
  now: number,
): Steps<void> {
  const { slackMessage } = q.t;
  const where = and(
    eq(slackMessage.conversationId, input.conversationId),
    eq(slackMessage.ts, input.ts),
  );
  const message = yield* q.one(q.orm.select().from(slackMessage).where(where).for("update"));
  if (!message || message.deletedAt !== null) return;
  const { change } = input;
  if (change.kind === "edited") {
    if (message.kind !== "question" || message.slackUserId !== change.slackUserId) return;
    if (message.editedTs && tsValue(message.editedTs) >= tsValue(change.editedTs)) return;
  }
  yield* q.exec(
    q.orm
      .update(slackMessage)
      .set(
        change.kind === "edited"
          ? { text: editedText(message, change.text), editedTs: change.editedTs, updatedAt: now }
          : { text: "", deletedAt: now, updatedAt: now },
      )
      .where(eq(slackMessage.id, message.id)),
  );
  yield* q.exec(
    q.orm
      .update(slackMessage)
      .set({ invalidatedAt: now, updatedAt: now })
      .where(and(eq(slackMessage.replyTo, message.id), isNull(slackMessage.invalidatedAt))),
  );
  // Paws's own answer was deleted: its question no longer has an answer anyone can see.
  if (change.kind === "deleted" && message.kind === "answer" && message.replyTo)
    yield* q.exec(
      q.orm
        .update(slackMessage)
        .set({ state: "unanswered", updatedAt: now })
        .where(and(eq(slackMessage.id, message.replyTo), eq(slackMessage.state, "answered"))),
    );
}
