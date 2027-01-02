import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  pgTable,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { RUNNER_TOOL_FAILURES } from "../../runner-protocol";
import { jsonb } from "./types";
import { workspace, workspaceUser } from "./workspace";

export const EXECUTION_STATES = [
  "waiting",
  "working",
  "away",
  "stopping",
  "done",
  "failed",
  "cancelled",
  "unclear",
] as const;
export type ExecutionState = (typeof EXECUTION_STATES)[number];

export const EXECUTION_FAILURES = [...RUNNER_TOOL_FAILURES, "no_issue_vm"] as const;
export type ExecutionFailure = (typeof EXECUTION_FAILURES)[number];

/* Invariant: One thing to do, with who allowed it, its limits, what it cost and how it ended. It names no workflow,
 * item or machine. Its queue job `execution:<id>` is the only lease a control plane has on it.
 */
export const execution = pgTable(
  "execution",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    team: text(),
    kind: text().notNull(),
    key: text().notNull(),
    number: integer().notNull(),
    input: jsonb().notNull(),
    /* Invariant: It changes something outside, so Paws never repeats it by itself. */
    changes: boolean().notNull(),
    allowedBy: text("allowed_by").references(() => workspaceUser.id),
    limitMs: bigint("limit_ms", { mode: "number" }).notNull(),
    deadlineAt: bigint("deadline_at", { mode: "number" }),
    /* Invariant: The end of a step over all its looks and tries. It is set with the first call, and only a wait for the plugin
     * moves it. */
    endsBy: bigint("ends_by", { mode: "number" }),
    /* Invariant: When the next look of a step is due. Until then it takes none of the places for work. */
    looksAt: bigint("looks_at", { mode: "number" }),
    /* Invariant: Since when it waits for its plugin. The next call moves the end by that time. */
    setupSince: bigint("setup_since", { mode: "number" }),
    dispatchId: text("dispatch_id"),
    state: text({ enum: EXECUTION_STATES }).notNull(),
    errors: integer().notNull().default(0),
    lost: integer().notNull().default(0),
    /* Invariant: Raised each time a control plane begins it. Only the newest start may send, finish or put it off. */
    starts: integer().notNull().default(0),
    /* Invariant: Holds `{value}`, so a result of null is still a result. An attempt that failed has its `stop` here. */
    result: jsonb(),
    reason: text(),
    /* Invariant: Only for a failure that Paws shows in its own words. Everything else has just a reason. */
    reasonCode: text("reason_code", { enum: EXECUTION_FAILURES }),
    usage: jsonb(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    endedAt: bigint("ended_at", { mode: "number" }),
  },
  (table) => [
    unique("execution_number").on(table.workspaceId, table.key, table.number),
    /* Invariant: The next number may wait while the one before it still saves its work. */
    uniqueIndex("execution_open")
      .on(table.workspaceId, table.key)
      .where(sql`${table.endedAt} IS NULL AND ${table.state} <> 'stopping'`),
    index("execution_unfinished")
      .on(table.id)
      .where(sql`${table.endedAt} IS NULL`),
    index("execution_ended").on(table.endedAt),
    index("execution_dispatch").on(table.dispatchId),
    check("execution_check_number", sql`${table.number} > 0`),
    check("execution_check_limit", sql`${table.limitMs} > 0`),
    check(
      "execution_check_state",
      sql`${table.state} IN ('waiting', 'working', 'away', 'stopping', 'done', 'failed', 'cancelled', 'unclear')`,
    ),
    check(
      "execution_check_reason_code",
      sql`${table.reasonCode} IS NULL OR ${table.reasonCode} IN ('timed_out', 'checksum', 'download', 'size_limit', 'configuration', 'history', 'https_destination', 'output_format', 'shared_runner', 'sandbox', 'no_issue_vm')`,
    ),
    check(
      "execution_check_away",
      sql`${table.state} NOT IN ('away', 'stopping') OR (${table.dispatchId} IS NOT NULL AND ${table.deadlineAt} IS NOT NULL)`,
    ),
    check(
      "execution_check_ended",
      sql`(${table.endedAt} IS NULL) = (${table.state} IN ('waiting', 'working', 'away', 'stopping'))`,
    ),
  ],
);
