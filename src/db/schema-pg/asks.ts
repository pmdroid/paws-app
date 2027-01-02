import { LINK_ASK_KINDS } from "../../core";
import { bigint, check, index, pgTable, text, unique, uniqueIndex } from "drizzle-orm/pg-core";
import { jsonb, tsvector } from "./types";
import { sql } from "drizzle-orm";
import { workspace, workspaceUser } from "./workspace";
import { workItem } from "./items";

export const decisionMemory = pgTable(
  "decision_memory",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    questionId: text("question_id")
      .notNull()
      .references(() => question.id),
    statement: text().notNull(),
    scopeGlobs: jsonb("scope_globs").notNull(),
    tags: jsonb().notNull(),
    revision: bigint({ mode: "number" }).default(1).notNull(),
    retiredAt: bigint("retired_at", { mode: "number" }),
    savedBy: text("saved_by")
      .notNull()
      .references(() => workspaceUser.id),
    updatedBy: text("updated_by")
      .notNull()
      .references(() => workspaceUser.id),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
    search: tsvector().generatedAlwaysAs(
      sql`to_tsvector('simple', regexp_replace(statement || ' ' || tags::text, '[[:punct:]]+', ' ', 'g'))`,
    ),
  },
  (table) => [
    unique().on(table.questionId),
    index("decision_memory_search_idx").using("gin", table.search),
  ],
);

export const decisionSuggestion = pgTable(
  "decision_suggestion",
  {
    id: text().primaryKey(),
    questionId: text("question_id")
      .notNull()
      .references(() => question.id),
    decisionId: text("decision_id")
      .notNull()
      .references(() => decisionMemory.id),
    revision: bigint({ mode: "number" }).notNull(),
    statement: text().notNull(),
    acceptedBy: text("accepted_by"),
    acceptedAt: bigint("accepted_at", { mode: "number" }),
  },
  (table) => [
    unique().on(table.questionId, table.decisionId),
    uniqueIndex("decision_suggestion_answer")
      .on(table.questionId)
      .where(sql`accepted_at IS NOT NULL`),
  ],
);

export const QUESTION_KINDS = [
  "agent",
  "clarification",
  "repository",
  "runner-wait",
  "closeout-help",
  "ci-help",
  "time-limit",
  "visual-review",
  "github-auth",
  "split",
  "link",
  "push-outage",
  "policy-outage",
] as const;
export type QuestionKind = (typeof QUESTION_KINDS)[number];
export const QUESTION_STATUSES = ["queued", "open", "answered"] as const;
export type QuestionStatus = (typeof QUESTION_STATUSES)[number];

export const question = pgTable(
  "question",
  {
    id: text().primaryKey(),
    itemId: text("item_id").notNull(),
    runId: text("run_id"),
    sessionId: text("session_id").notNull(),
    kind: text({ enum: QUESTION_KINDS }).default("agent").notNull(),
    body: text().notNull(),
    context: text(),
    options: jsonb(),
    commits: jsonb(),
    status: text({ enum: QUESTION_STATUSES }).notNull(),
    answer: text(),
    answeredBy: text("answered_by"),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    answeredAt: bigint("answered_at", { mode: "number" }),
    cancelledAt: bigint("cancelled_at", { mode: "number" }),
    answerEventKey: text("answer_event_key"),
    reason: text(),
    handoffVersion: bigint("handoff_version", { mode: "number" }),
  },
  (table) => [
    uniqueIndex("question_answer_event")
      .on(table.sessionId, table.answerEventKey)
      .where(sql`answer_event_key IS NOT NULL`),
    uniqueIndex("question_one_active_session")
      .on(table.sessionId)
      .where(sql`status = 'open' AND cancelled_at IS NULL`),
    index("question_run_kind").on(table.runId, table.kind),
    index("question_session_open").on(table.sessionId, table.status),
    check("question_check_2", sql`status IN ('queued', 'open', 'answered')`),
    check(
      "question_kind",
      sql`${table.kind} IN ('agent', 'clarification', 'repository', 'runner-wait', 'closeout-help', 'ci-help', 'time-limit', 'visual-review', 'github-auth', 'split', 'link', 'push-outage', 'policy-outage')`,
    ),
  ],
);

export const planProposal = pgTable(
  "plan_proposal",
  {
    questionId: text("question_id").primaryKey(),
    itemId: text("item_id")
      .notNull()
      .references(() => workItem.id),
    parentIssueId: text("parent_issue_id"),
    repository: text(),
    drafts: jsonb().notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    filed: jsonb(),
    filedAt: bigint("filed_at", { mode: "number" }),
    project: jsonb(),
    projectFiled: jsonb("project_filed"),
  },
  (table) => [index("plan_proposal_item").on(table.itemId)],
);

export const linkAsk = pgTable(
  "link_ask",
  {
    questionId: text("question_id")
      .primaryKey()
      .references(() => question.id),
    itemId: text("item_id").notNull(),
    kind: text({ enum: LINK_ASK_KINDS }).notNull(),
    headCommit: text("head_commit").notNull(),
    link: text().notNull(),
    title: text().notNull(),
    detail: text().notNull(),
    answerers: jsonb().notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    decision: text(),
    note: text(),
    decidedBy: text("decided_by"),
    decidedAt: bigint("decided_at", { mode: "number" }),
    closedReason: text("closed_reason"),
    closedAt: bigint("closed_at", { mode: "number" }),
    rounds: jsonb(),
    pendingLinearChoice: jsonb("pending_linear_choice").$type<{ author: string; label: string }>(),
    spend: jsonb(),
  },
  (table) => [
    index("link_ask_item_open").on(table.itemId, table.closedAt),
    check(
      "link_ask_check_1",
      sql`kind IN ('bypass', 'screenshots', 'risk', 'question', 'rounds', 'rule', 'spend')`,
    ),
    check(
      "link_ask_check_3",
      sql`decision IN ('approve', 'changes', 'answer', 'rethink', 'continue', 'split', 'stop')`,
    ),
    check(
      "link_ask_check_4",
      sql`closed_reason IN ('decided', 'guidance', 'head_moved', 'cancelled')`,
    ),
  ],
);
