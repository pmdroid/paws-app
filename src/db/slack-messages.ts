import { and, asc, desc, eq, isNull, lte, max } from "drizzle-orm";
import type { Q, Steps } from "./db";
import { ulid } from "../core";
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
      .returning({ replyTo: slackMessage.replyTo }),
  );
  for (const { replyTo } of answers)
    if (replyTo)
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

export type SlackChatCutoff = { ts: string; seq: number };

export function* slackChatCutoffSteps(
  q: Q,
  input: { requestId: string; conversationId: string; ts: string },
): Steps<SlackChatCutoff> {
  const { slackChatInput, slackMessage } = q.t;
  const stored = yield* q.one(
    q.orm
      .select({ ts: slackChatInput.cutoffTs, seq: slackChatInput.cutoffSeq })
      .from(slackChatInput)
      .where(eq(slackChatInput.requestId, input.requestId))
      .orderBy(asc(slackChatInput.attempt))
      .limit(1),
  );
  if (stored) return { ts: stored.ts, seq: Number(stored.seq) };
  const last = yield* q.one(
    q.orm
      .select({ seq: max(slackMessage.seq) })
      .from(slackMessage)
      .where(eq(slackMessage.conversationId, input.conversationId)),
  );
  return { ts: input.ts, seq: Number(last?.seq ?? 0) };
}

export function* slackSnapshotRowsSteps(
  q: Q,
  conversationId: string,
  cutoff: SlackChatCutoff,
): Steps<SlackMessage[]> {
  const { slackMessage } = q.t;
  const latest = yield* q.all(
    q.orm
      .select()
      .from(slackMessage)
      .where(
        and(
          eq(slackMessage.conversationId, conversationId),
          lte(slackMessage.seq, cutoff.seq),
          isNull(slackMessage.deletedAt),
        ),
      )
      .orderBy(desc(slackMessage.seq))
      .limit(HISTORY_ROWS),
  );
  return latest.reverse();
}

export function* recordSlackChatInputSteps(
  q: Q,
  input: {
    requestId: string;
    attempt: number;
    conversationId: string;
    cutoff: SlackChatCutoff;
    messageIds: string[];
    sources: string[];
    omitted: number;
  },
  now: number,
): Steps<void> {
  const { cutoff, ...rest } = input;
  yield* q.exec(
    q.orm
      .insert(q.t.slackChatInput)
      .values({ ...rest, cutoffTs: cutoff.ts, cutoffSeq: cutoff.seq, createdAt: now })
      .onConflictDoNothing(),
  );
}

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
          ? { text: change.text, editedTs: change.editedTs, updatedAt: now }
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
