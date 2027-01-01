import {
  bigint,
  boolean,
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { workspace } from "./workspace";

export const slackModelSetting = pgTable(
  "slack_model_setting",
  {
    workspaceId: text("workspace_id")
      .primaryKey()
      .references(() => workspace.id),
    agent: text().notNull().default("runner"),
    provider: text(),
    model: text(),
    timeoutMs: integer("timeout_ms").notNull(),
    maxSteps: integer("max_steps").notNull(),
    maxInputTokens: integer("max_input_tokens").notNull(),
    maxOutputTokens: integer("max_output_tokens").notNull(),
    requestsPerHour: integer("requests_per_hour").notNull(),
    tokensPerDay: integer("tokens_per_day").notNull(),
    privacyAcknowledged: boolean("privacy_acknowledged").notNull().default(false),
    zeroDataRetention: boolean("zero_data_retention").notNull().default(false),
    revision: bigint({ mode: "number" }).notNull().default(1),
    keyRevision: bigint("key_revision", { mode: "number" }).notNull().default(0),
    checkedRevision: bigint("checked_revision", { mode: "number" }),
    checkedProvider: text("checked_provider"),
    checkedModel: text("checked_model"),
    checkedKeyRevision: bigint("checked_key_revision", { mode: "number" }),
    checkedPolicy: text("checked_policy"),
    checkedAt: bigint("checked_at", { mode: "number" }),
    checkFailure: text("check_failure"),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  () => [
    check("slack_model_setting_agent", sql`agent IN ('runner','api')`),
    check(
      "slack_model_setting_provider",
      sql`provider IS NULL OR provider IN ('anthropic','openai','openrouter')`,
    ),
  ],
);

export const slackModelKey = pgTable("slack_model_key", {
  workspaceId: text("workspace_id")
    .primaryKey()
    .references(() => slackModelSetting.workspaceId, { onDelete: "cascade" }),
  provider: text().notNull(),
  revision: bigint({ mode: "number" }).notNull(),
  ciphertext: text().notNull(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
});

export const slackModelUsage = pgTable(
  "slack_model_usage",
  {
    requestId: text("request_id").notNull(),
    attempt: integer().notNull(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    slackUserId: text("slack_user_id").notNull(),
    provider: text().notNull(),
    model: text().notNull(),
    responseModel: text("response_model"),
    settingsRevision: bigint("settings_revision", { mode: "number" }).notNull(),
    sent: boolean().notNull(),
    status: text({ enum: ["running", "answered", "failed"] }).notNull(),
    failure: text(),
    steps: integer().notNull().default(0),
    toolCalls: integer("tool_calls").notNull().default(0),
    inputTokens: bigint("input_tokens", { mode: "number" }).notNull().default(0),
    outputTokens: bigint("output_tokens", { mode: "number" }).notNull().default(0),
    cachedInputTokens: bigint("cached_input_tokens", { mode: "number" }).notNull().default(0),
    reasoningTokens: bigint("reasoning_tokens", { mode: "number" }).notNull().default(0),
    totalTokens: bigint("total_tokens", { mode: "number" }).notNull().default(0),
    startedAt: bigint("started_at", { mode: "number" }).notNull(),
    finishedAt: bigint("finished_at", { mode: "number" }),
    latencyMs: integer("latency_ms"),
  },
  (t) => [
    primaryKey({ columns: [t.requestId, t.attempt] }),
    index("slack_model_usage_workspace").on(t.workspaceId, t.startedAt),
    check("slack_model_usage_status", sql`status IN ('running','answered','failed')`),
  ],
);
