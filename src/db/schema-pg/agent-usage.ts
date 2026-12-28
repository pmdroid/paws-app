import { sql } from "drizzle-orm";
import { bigint, boolean, check, index, pgTable, text, unique } from "drizzle-orm/pg-core";

const count = (name: string) => bigint(name, { mode: "number" });

export const agentUsage = pgTable(
  "agent_usage",
  {
    id: text().primaryKey(),
    runId: text("run_id"),
    generation: bigint({ mode: "number" }),
    receiptOrder: bigint("receipt_order", { mode: "bigint" }).generatedAlwaysAsIdentity(),
    commandId: text("command_id").notNull(),
    itemId: text("item_id"),
    workspaceId: text("workspace_id").notNull(),
    ownerUserId: text("owner_user_id"),
    linearProjectId: text("linear_project_id"),
    linearProjectName: text("linear_project_name"),
    repository: text(),
    agent: text().notNull(),
    model: text(),
    // Why: The provider of the signed route. Empty when the agent reached its own maker.
    provider: text(),
    accountId: text("account_id"),
    billing: text({ enum: ["included", "extra_usage", "pay_per_use"] }),
    sessionId: text("session_id"),
    inputTokens: count("input_tokens"),
    outputTokens: count("output_tokens"),
    thoughtTokens: count("thought_tokens"),
    cachedReadTokens: count("cached_read_tokens"),
    cachedWriteTokens: count("cached_write_tokens"),
    totalTokens: count("total_tokens"),
    costMicros: bigint("cost_micros", { mode: "bigint" }),
    currency: text(),
    cumInputTokens: count("cum_input_tokens"),
    cumOutputTokens: count("cum_output_tokens"),
    cumThoughtTokens: count("cum_thought_tokens"),
    cumCachedReadTokens: count("cum_cached_read_tokens"),
    cumCachedWriteTokens: count("cum_cached_write_tokens"),
    cumTotalTokens: count("cum_total_tokens"),
    cumCostMicros: bigint("cum_cost_micros", { mode: "bigint" }),
    reported: boolean().notNull(),
    review: boolean().default(false),
    observedAt: bigint("observed_at", { mode: "number" }).notNull(),
  },
  (table) => [
    check(
      "agent_usage_billing_check",
      sql`${table.billing} IN ('included', 'extra_usage', 'pay_per_use')`,
    ),
    unique("agent_usage_result")
      .on(table.runId, table.generation, table.commandId)
      .nullsNotDistinct(),
    index("agent_usage_session").on(
      table.workspaceId,
      table.agent,
      table.sessionId,
      table.receiptOrder,
    ),
  ],
);
