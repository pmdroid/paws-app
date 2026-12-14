import { and, asc, eq, isNotNull, isNull, lt } from "drizzle-orm";
import type { Q, Steps } from "./db";
import { lockSlackStatusSteps } from "./slack-threads";
import { ulid } from "../core";

export type SlackNoteKind = "observation" | "guess" | "decision";

export type SlackNoteSource = { repository: string; ref: string; commit: string };

export type SlackNoteInput = {
  kind: SlackNoteKind;
  text: string;
  repository: string | null;
  path: string | null;
  symbol: string | null;
  commit: string | null;
};

export type SlackNote = SlackNoteInput & {
  id: string;
  conversationId: string;
  workspaceId: string;
  requestId: string;
  authorUserId: string;
  sources: SlackNoteSource[];
  linearTeamIds: string[];
  createdAt: number;
};

// A note a channel chat answer left: authored by a Slack user, never a Paws member, and
// derived from the answer's sources (tool:<grant>:<conn>:<op>:<resource>).
export type SlackChatNote = {
  id: string;
  requestId: string;
  authorSlackUserId: string;
  kind: SlackNoteKind;
  text: string;
  sources: string[];
  createdAt: number;
};

const MAX_NOTES = 16;
const MAX_NOTE_BYTES = 1024;
const MAX_RUN_BYTES = 16384;

export function* addSlackNotesSteps(
  q: Q,
  input: {
    conversationId: string;
    workspaceId: string;
    requestId: string;
    authorUserId: string | null;
    authorSlackUserId?: string;
    sources: SlackNoteSource[] | string[];
    linearTeamIds: string[];
    notes: SlackNoteInput[];
    now: number;
  },
): Steps<number> {
  const { notes, now, ...run } = input;
  const kept: SlackNoteInput[] = [];
  let bytes = 0;
  for (const note of notes) {
    const size = Buffer.byteLength(note.text, "utf8");
    if (kept.length === MAX_NOTES) break;
    if (size === 0 || size > MAX_NOTE_BYTES || bytes + size > MAX_RUN_BYTES) continue;
    kept.push(note);
    bytes += size;
  }
  if (kept.length === 0) return 0;
  return yield* q.transaction(function* (tx) {
    const table = tx.t.slackThreadNote;
    yield* lockSlackStatusSteps(tx, `slack.notes:${run.requestId}`);
    const existing = yield* tx.one(
      tx.orm
        .select({ id: table.id })
        .from(table)
        .where(eq(table.requestId, run.requestId))
        .limit(1),
    );
    if (existing) return 0;
    const ids = kept.map(() => ulid(now)).sort();
    yield* tx.exec(
      tx.orm
        .insert(table)
        .values(kept.map((note, index) => ({ ...run, ...note, id: ids[index]!, createdAt: now }))),
    );
    return kept.length;
  });
}

// Channel chat notes stay hidden until Slack confirms the answer that wrote them.
export function* addSlackChatNotesSteps(
  q: Q,
  input: {
    conversationId: string;
    workspaceId: string;
    requestId: string;
    authorSlackUserId: string;
    sources: string[];
    notes: SlackNoteInput[];
    now: number;
  },
): Steps<number> {
  return yield* addSlackNotesSteps(q, { ...input, authorUserId: null, linearTeamIds: [] });
}

// Member notes only: channel chat notes never reach a member's or the runner lane's prompt.
export function* slackNotesSteps(q: Q, conversationId: string): Steps<SlackNote[]> {
  const table = q.t.slackThreadNote;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(table)
      .where(and(eq(table.conversationId, conversationId), isNotNull(table.authorUserId)))
      .orderBy(asc(table.createdAt), asc(table.id)),
  );
  return rows.map(({ authorSlackUserId: _slack, deliveredAt: _delivered, ...row }) => ({
    ...row,
    authorUserId: row.authorUserId!,
    kind: row.kind as SlackNoteKind,
    sources: row.sources as SlackNoteSource[],
    linearTeamIds: row.linearTeamIds as string[],
  }));
}

// Channel chat notes a later chat turn may read: delivered, and written by an answer recorded
// before beforeSeq that Slack confirmed and that no edit or deletion has since withdrawn.
// Callers still recheck each note's sources before using it.
export function* slackChatNotesSteps(
  q: Q,
  conversationId: string,
  beforeSeq: number,
): Steps<SlackChatNote[]> {
  const { slackThreadNote: table, slackMessage: answer } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ note: table })
      .from(table)
      .innerJoin(
        answer,
        and(
          eq(answer.conversationId, table.conversationId),
          eq(answer.requestId, table.requestId),
          eq(answer.kind, "answer"),
        ),
      )
      .where(
        and(
          eq(table.conversationId, conversationId),
          isNotNull(table.authorSlackUserId),
          isNotNull(table.deliveredAt),
          eq(answer.state, "confirmed"),
          lt(answer.seq, beforeSeq),
          isNull(answer.invalidatedAt),
          isNull(answer.deletedAt),
        ),
      )
      .orderBy(asc(answer.seq), asc(table.id)),
  );
  return rows.map(({ note: row }) => ({
    id: row.id,
    requestId: row.requestId,
    authorSlackUserId: row.authorSlackUserId!,
    kind: row.kind as SlackNoteKind,
    text: row.text,
    sources: row.sources as string[],
    createdAt: row.createdAt,
  }));
}
