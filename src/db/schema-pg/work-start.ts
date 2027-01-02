import { bigint, boolean, check, integer, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { workItem } from "./items";
import { workspace, workspaceUser } from "./workspace";

/* Why: How a work item came in through the start command: who saved it and with which key, what it asks for, and who approved and started it. `version` counts changes to the saved request, so a start can tell that nothing changed since the approval. */
export const workStart = pgTable(
  "work_start",
  {
    itemId: text("item_id")
      .primaryKey()
      .references(() => workItem.id),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    idempotencyKey: text("idempotency_key").notNull(),
    mode: text().notNull(),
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
    /* Why: A part of a split, a finding or work left for later. It belongs to other work, so it never gets a tracker issue of its own. */
    inPaws: boolean("in_paws").default(false).notNull(),
  },
  (table) => [
    uniqueIndex("work_start_key").on(table.workspaceId, table.idempotencyKey),
    check("work_start_mode", sql`mode IN ('code', 'answer', 'artifact', 'plan')`),
    check("work_start_needs_approval", sql`needs_approval IN (0,1)`),
    check("work_start_started", sql`(started_by IS NULL) = (started_at IS NULL)`),
  ],
);

/* Invariant: The one tracker issue that Paws makes for work that begins here. The try is saved before the tracker is called, so a lost answer never leads to a second issue. `claimed` has a next try, `created` has its issue, `uncertain` may have one that Paws can't find, and `refused` waits for somebody to start the work again. */
export const workIssue = pgTable(
  "work_issue",
  {
    itemId: text("item_id")
      .primaryKey()
      .references(() => workItem.id, { onDelete: "cascade" }),
    requestId: text("request_id").notNull(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    startedBy: text("started_by")
      .notNull()
      .references(() => workspaceUser.id),
    version: bigint({ mode: "number" }).notNull(),
    state: text({ enum: ["claimed", "created", "uncertain", "refused"] }).notNull(),
    reason: text(),
    tries: integer().default(0).notNull(),
    /* Invariant: Also there for a created issue, until the work has it. */
    nextAt: bigint("next_at", { mode: "number" }),
    lockedUntil: bigint("locked_until", { mode: "number" }),
    /* Invariant: When the first try began that may have made the issue. Null means that the tracker has made nothing. */
    sentAt: bigint("sent_at", { mode: "number" }),
    provider: text(),
    label: text(),
    instance: text(),
    place: text(),
    issueExternalId: text("issue_external_id"),
    issueKey: text("issue_key"),
    issueUrl: text("issue_url"),
    /* Why: What the tracker said when the work got its issue. Paws keeps its own text until somebody changes it there. */
    textHash: text("text_hash"),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [
    uniqueIndex("work_issue_request").on(table.requestId),
    check("work_issue_state", sql`state IN ('claimed','created','uncertain','refused')`),
    check(
      "work_issue_address",
      sql`state <> 'created' OR (issue_external_id IS NOT NULL AND issue_key IS NOT NULL AND provider IS NOT NULL AND instance IS NOT NULL)`,
    ),
    check("work_issue_next", sql`state <> 'claimed' OR next_at IS NOT NULL`),
    check(
      "work_issue_sent",
      sql`sent_at IS NULL OR (provider IS NOT NULL AND instance IS NOT NULL AND place IS NOT NULL)`,
    ),
  ],
);
