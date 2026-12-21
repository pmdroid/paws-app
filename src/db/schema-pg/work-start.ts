import { bigint, check, integer, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { workItem } from "./items";
import { workspace, workspaceUser } from "./workspace";

/**
 * How a work item came in through the start command: who saved it and with which key, what it
 * asks for, and who approved and started it. `version` counts changes to the saved request, so a
 * start can tell that nothing changed since the approval.
 */
export const workStart = pgTable(
  "work_start",
  {
    itemId: text("item_id")
      .primaryKey()
      .references(() => workItem.id),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    /** The caller's idempotency key. The same key in a workspace returns the same item. */
    idempotencyKey: text("idempotency_key").notNull(),
    mode: text().notNull(),
    /** `owner/repo` of a repository the workspace connected, or null to choose one later. */
    repository: text(),
    version: bigint({ mode: "number" }).default(0).notNull(),
    needsApproval: integer("needs_approval").default(0).notNull(),
    proposedBy: text("proposed_by")
      .notNull()
      .references(() => workspaceUser.id),
    proposedAt: bigint("proposed_at", { mode: "number" }).notNull(),
    approvedBy: text("approved_by").references(() => workspaceUser.id),
    approvedVersion: bigint("approved_version", { mode: "number" }),
    approvedAt: bigint("approved_at", { mode: "number" }),
    startedBy: text("started_by").references(() => workspaceUser.id),
    startedAt: bigint("started_at", { mode: "number" }),
  },
  (table) => [
    uniqueIndex("work_start_key").on(table.workspaceId, table.idempotencyKey),
    check("work_start_mode", sql`mode IN ('code', 'answer', 'artifact', 'plan')`),
    check("work_start_needs_approval", sql`needs_approval IN (0,1)`),
    check("work_start_started", sql`(started_by IS NULL) = (started_at IS NULL)`),
  ],
);
