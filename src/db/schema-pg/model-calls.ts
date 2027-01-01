import { sql } from "drizzle-orm";
import { bigint, check, index, integer, pgTable, text } from "drizzle-orm/pg-core";
import { workspace } from "./workspace";

export const MODEL_CALL_STATES = ["open", "done", "failed", "cut", "unknown", "refused"] as const;
export type ModelCallState = (typeof MODEL_CALL_STATES)[number];

/* Security: One row for each model call that an API key pays. It never holds the key, a prompt or an answer.
 * `unknown` means that the provider may have got the call and may bill it, but Paws saw no answer.
 */
export const modelCall = pgTable(
  "model_call",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    runnerId: text("runner_id").notNull(),
    commandId: text("command_id").notNull(),
    runId: text("run_id"),
    generation: bigint({ mode: "number" }),
    agent: text().notNull(),
    accountId: text("account_id").notNull(),
    keyRevision: bigint("key_revision", { mode: "number" }).notNull(),
    provider: text().notNull(),
    path: text().notNull(),
    model: text(),
    state: text({ enum: MODEL_CALL_STATES }).default("open").notNull(),
    httpStatus: integer("http_status"),
    serverId: text("server_id").notNull(),
    startedAt: bigint("started_at", { mode: "number" }).notNull(),
    seenAt: bigint("seen_at", { mode: "number" }).notNull(),
    endedAt: bigint("ended_at", { mode: "number" }),
  },
  (table) => [
    index("model_call_open")
      .on(table.seenAt)
      .where(sql`state = 'open'`),
    index("model_call_started").on(table.startedAt),
    check("model_call_state", sql`state IN ('open','done','failed','cut','unknown','refused')`),
    check("model_call_ended", sql`(state = 'open') = (ended_at IS NULL)`),
    check("model_call_run", sql`(run_id IS NULL) = (generation IS NULL)`),
  ],
);
