import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { jsonb } from "./types";
import { workItem } from "./items";
import { inboxEvent, outbox } from "./outbox";

export const slackConversation = pgTable(
  "slack_conversation",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    teamId: text("team_id").notNull(),
    appId: text("app_id"),
    installGeneration: bigint("install_generation", { mode: "number" }).notNull(),
    channelId: text("channel_id").notNull(),
    threadTs: text("thread_ts").notNull(),
    startedBySlackUserId: text("started_by_slack_user_id").notNull(),
    startedEventId: text("started_event_id").notNull(),
    replyChannelId: text("reply_channel_id").notNull(),
    replyThreadTs: text("reply_thread_ts").notNull(),
    workItemId: text("work_item_id").references(() => workItem.id),
    issueId: text("issue_id"),
    stoppedTs: text("stopped_ts"),
    stoppedBySlackUserId: text("stopped_by_slack_user_id"),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [
    unique("slack_conversation_thread").on(
      table.workspaceId,
      table.teamId,
      table.channelId,
      table.threadTs,
      table.installGeneration,
    ),
  ],
);

export const slackMessage = pgTable(
  "slack_message",
  {
    id: text().primaryKey(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => slackConversation.id),
    workspaceId: text("workspace_id").notNull(),
    seq: bigint({ mode: "number" }).notNull(),
    kind: text().notNull(),
    actorKind: text("actor_kind").notNull(),
    slackUserId: text("slack_user_id"),
    ts: text(),
    eventId: text("event_id"),
    inboxKey: text("inbox_key").references(() => inboxEvent.dedupeKey, { onDelete: "set null" }),
    outboxId: bigint("outbox_id", { mode: "number" }).references(() => outbox.id, {
      onDelete: "set null",
    }),
    requestId: text("request_id").notNull(),
    replyTo: text("reply_to"),
    state: text().notNull(),
    text: text().notNull(),
    sources: jsonb().$type<string[]>().notNull().default([]),
    editedTs: text("edited_ts"),
    invalidatedAt: bigint("invalidated_at", { mode: "number" }),
    deletedAt: bigint("deleted_at", { mode: "number" }),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [
    check("slack_message_kind", sql`kind IN ('question', 'answer', 'follow_up')`),
    check(
      "slack_message_actor",
      sql`actor_kind IN ('slack_channel', 'member', 'paws', 'schedule')`,
    ),
    check(
      "slack_message_state",
      sql`state IN ('pending', 'answered', 'unanswered', 'stopped', 'delivering', 'confirmed', 'failed', 'withheld', 'uncertain')`,
    ),
    unique("slack_message_seq").on(table.conversationId, table.seq),
    unique("slack_message_request").on(table.kind, table.requestId),
    uniqueIndex("slack_message_ts")
      .on(table.conversationId, table.ts)
      .where(sql`ts IS NOT NULL`),
    uniqueIndex("slack_message_event")
      .on(table.conversationId, table.eventId)
      .where(sql`event_id IS NOT NULL`),
    index("slack_message_outbox")
      .on(table.outboxId)
      .where(sql`outbox_id IS NOT NULL`),
  ],
);

export const slackChatInput = pgTable(
  "slack_chat_input",
  {
    requestId: text("request_id").notNull(),
    attempt: integer().notNull(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => slackConversation.id),
    cutoffTs: text("cutoff_ts").notNull(),
    cutoffSeq: bigint("cutoff_seq", { mode: "number" }).notNull(),
    messageIds: jsonb("message_ids").$type<string[]>().notNull(),
    sources: jsonb().$type<string[]>().notNull(),
    omitted: integer().notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.requestId, table.attempt] })],
);

export const slackThreadNote = pgTable(
  "slack_thread_note",
  {
    id: text().primaryKey(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => slackConversation.id),
    workspaceId: text("workspace_id").notNull(),
    requestId: text("request_id").notNull(),
    authorUserId: text("author_user_id").notNull(),
    kind: text().notNull(),
    text: text().notNull(),
    repository: text(),
    path: text(),
    symbol: text(),
    commit: text(),
    sources: jsonb().notNull(),
    linearTeamIds: jsonb("linear_team_ids").notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [
    check("slack_thread_note_kind", sql`kind IN ('observation', 'guess', 'decision')`),
    index("slack_thread_note_conversation").on(table.conversationId, table.createdAt),
  ],
);

export const slackFollowUp = pgTable(
  "slack_follow_up",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    teamId: text("team_id").notNull(),
    channelId: text("channel_id").notNull(),
    threadTs: text("thread_ts").notNull(),
    generation: bigint({ mode: "number" }).notNull(),
    slackUserId: text("slack_user_id").notNull(),
    userId: text("user_id").notNull(),
    linkId: text("link_id").notNull(),
    mentionTs: text("mention_ts").notNull(),
    purpose: text().notNull(),
    trigger: jsonb().notNull(),
    status: text().notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    dueAt: bigint("due_at", { mode: "number" }),
    expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
    claimedAt: bigint("claimed_at", { mode: "number" }),
    finishedAt: bigint("finished_at", { mode: "number" }),
  },
  (table) => [
    check(
      "slack_follow_up_status",
      sql`status IN ('pending', 'claimed', 'done', 'cancelled', 'expired')`,
    ),
    check("slack_follow_up_purpose", sql`char_length(purpose) BETWEEN 1 AND 500`),
    index("slack_follow_up_thread").on(
      table.workspaceId,
      table.teamId,
      table.channelId,
      table.threadTs,
      table.generation,
    ),
    index("slack_follow_up_user").on(table.userId, table.status),
  ],
);
