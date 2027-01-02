import {
  DEADLINE_ACTIONS,
  ITEM_CI_RUN_KINDS,
  RUN_KINDS,
  RUN_STATUSES,
  WORK_ITEM_EVENT_KINDS,
  WORK_ITEM_STATES,
  WORK_STEPS,
} from "../../core";
import {
  type AnyPgColumn,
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
import { sql } from "drizzle-orm";
import { question } from "./asks";
import { workspace, workspaceUser } from "./workspace";
import type { AcceptanceSnapshot, WaitReason } from "../../core";
import { DELIVERIES, ulid } from "../../core";

export const run = pgTable(
  "run",
  {
    id: text().primaryKey(),
    itemId: text("item_id")
      .notNull()
      .references(() => workItem.id),
    kind: text({ enum: RUN_KINDS }).notNull(),
    agent: text().notNull(),
    status: text({ enum: RUN_STATUSES }).notNull(),
    checkpoint: jsonb(),
    freshSession: integer("fresh_session").default(0).notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
    ownerInstance: text("owner_instance"),
  },
  (table) => [
    index("run_item").on(table.itemId, table.createdAt),
    index("run_owner_instance").on(table.ownerInstance),
    check("run_check_1", sql`status IN ('provisioning', 'active', 'ended', 'lost')`),
    check("run_check_3", sql`fresh_session IN (0, 1)`),
    check(
      "run_kind",
      sql`${table.kind} IN ('plan', 'implement', 'fix', 'rebase', 'review', 'recheck')`,
    ),
  ],
);

export const runProfile = pgTable("run_profile", {
  runId: text("run_id")
    .primaryKey()
    .references(() => run.id, { onDelete: "cascade" }),
  snapshot: jsonb().notNull(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
});

export const taskRequest = pgTable("task_request", {
  taskKey: text("task_key").primaryKey(),
  classification: jsonb().notNull(),
});

export const workItemRepository = pgTable("work_item_repository", {
  itemId: text("item_id")
    .primaryKey()
    .references(() => workItem.id),
  owner: text().notNull(),
  repo: text().notNull(),
  remoteUrl: text("remote_url").notNull(),
});

export const workItemRepositoryQuestion = pgTable("work_item_repository_question", {
  itemId: text("item_id")
    .primaryKey()
    .references(() => workItem.id),
  questionId: text("question_id")
    .notNull()
    .references(() => question.id),
  candidates: jsonb().notNull(),
  chosenRepository: jsonb("chosen_repository"),
});

export const workItemLinkedPull = pgTable("work_item_linked_pull", {
  itemId: text("item_id")
    .primaryKey()
    .references(() => workItem.id),
  owner: text(),
  repo: text(),
  number: integer(),
  headBranch: text("head_branch"),
  headSha: text("head_sha"),
  questionId: text("question_id").references(() => question.id),
  candidates: jsonb(),
});

export const workItemScheduling = pgTable(
  "work_item_scheduling",
  {
    itemId: text("item_id")
      .primaryKey()
      .references(() => workItem.id),
    projectId: text("project_id"),
    projectKnown: integer("project_known").notNull(),
    priority: bigint({ mode: "number" }).default(0).notNull(),
    paths: jsonb(),
    projectLeadId: text("project_lead_id"),
  },
  () => [
    check("work_item_scheduling_check_1", sql`project_known IN (0,1)`),
    check("work_item_scheduling_check_2", sql`priority BETWEEN 0 AND 4`),
  ],
);

export const workItemSpecification = pgTable(
  "work_item_specification",
  {
    itemId: text("item_id")
      .primaryKey()
      .references(() => workItem.id),
    hash: text().notNull(),
    revision: bigint({ mode: "number" }).notNull(),
    present: integer().notNull(),
  },
  () => [
    check("work_item_specification_check_1", sql`revision>0`),
    check("work_item_specification_check_2", sql`present IN (0,1)`),
  ],
);

export const workDependency = pgTable(
  "work_dependency",
  {
    blockerKind: text("blocker_kind").notNull(),
    blockerRef: text("blocker_ref").notNull(),
    blockerKey: text("blocker_key"),
    blockedKind: text("blocked_kind").notNull(),
    blockedRef: text("blocked_ref").notNull(),
    hold: text(),
    /* Invariant: The runner release that has the merge, or the deployed merge commit. Null until then. */
    holdMet: text("hold_met"),
    releasedAt: bigint("released_at", { mode: "number" }),
  },
  (table) => [
    primaryKey({
      columns: [table.blockedRef, table.blockedKind, table.blockerRef, table.blockerKind],
      name: "work_dependency_pk",
    }),
    index("work_dependency_blocker").on(table.blockerRef, table.blockerKind),
    check(
      "work_dependency_not_self",
      sql`blocker_kind <> blocked_kind OR blocker_ref <> blocked_ref`,
    ),
    check(
      "work_dependency_hold",
      sql`(hold IS NULL OR hold IN ('runner_release', 'deploy')) AND (hold_met IS NULL OR hold IS NOT NULL)`,
    ),
    check(
      "work_dependency_kind",
      sql`blocker_kind ~ '^[a-z][a-z0-9_-]*$' AND blocked_kind ~ '^[a-z][a-z0-9_-]*$'`,
    ),
  ],
);

export const itemDependencySnapshot = pgTable(
  "item_dependency_snapshot",
  {
    itemId: text("item_id")
      .primaryKey()
      .references(() => workItem.id),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    generation: bigint({ mode: "number" }).notNull(),
    scope: jsonb().notNull(),
    blockerStates: jsonb("blocker_states").notNull(),
    externalEvidence: jsonb("external_evidence").default({}).notNull(),
    blockerKeys: jsonb("blocker_keys").default([]).notNull(),
  },
  () => [check("item_dependency_snapshot_check_1", sql`generation>0`)],
);

export const itemReconciliationRequest = pgTable("item_reconciliation_request", {
  itemId: text("item_id")
    .primaryKey()
    .references(() => workItem.id),
  workspaceId: text("workspace_id")
    .notNull()
    .references(() => workspace.id),
  token: text().notNull(),
});

export const itemReconciliationEffect = pgTable(
  "item_reconciliation_effect",
  {
    itemId: text("item_id")
      .notNull()
      .references(() => workItem.id),
    kind: text({ enum: ["spec", "removed", "canceled"] }).notNull(),
    token: text().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.itemId, table.kind],
      name: "item_reconciliation_effect_item_id_kind_pk",
    }),
    check("item_reconciliation_effect_check_1", sql`kind IN ('spec','removed','canceled')`),
  ],
);

export const usagePause = pgTable("usage_pause", {
  runId: text("run_id")
    .primaryKey()
    .references(() => run.id),
  itemId: text("item_id")
    .notNull()
    .references(() => workItem.id),
  agent: text().notNull(),
  runnerId: text("runner_id"),
  resetsAt: bigint("resets_at", { mode: "number" }),
  resumeAt: bigint("resume_at", { mode: "number" }).notNull(),
  pausedAt: bigint("paused_at", { mode: "number" }).notNull(),
});

export const queuePosition = pgTable(
  "queue_position",
  {
    itemId: text("item_id")
      .primaryKey()
      .references(() => workItem.id),
    position: bigint({ mode: "number" }).notNull(),
    busySlots: bigint("busy_slots", { mode: "number" }).notNull(),
    totalSlots: bigint("total_slots", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
    ownerCap: bigint("owner_cap", { mode: "number" }),
    waitingFor: jsonb("waiting_for"),
  },
  () => [
    check("queue_position_check_1", sql`position >= 1`),
    check("queue_position_check_2", sql`busy_slots >= 0`),
    check("queue_position_check_3", sql`total_slots >= 1`),
    check("queue_position_check_4", sql`owner_cap IS NULL OR owner_cap >= 1`),
  ],
);

export const workItemMergeSettings = pgTable(
  "work_item_merge_settings",
  {
    itemId: text("item_id")
      .primaryKey()
      .references(() => workItem.id),
    mergeOrder: text("merge_order").notNull(),
    mainMoved: text("main_moved").notNull(),
    resolvedJson: text("resolved_json").notNull(),
    resolvedAt: bigint("resolved_at", { mode: "number" }).notNull(),
  },
  () => [
    check(
      "work_item_merge_settings_check_1",
      sql`merge_order IN ('queue','ci-green','github-queue')`,
    ),
    check(
      "work_item_merge_settings_check_2",
      sql`main_moved IN ('overlap','green','ci','closeout')`,
    ),
  ],
);

export const TRACKER_READ_KINDS = [
  "project_overview",
  "repository_hints",
  "repository_suggestions",
] as const;
export type TrackerReadKind = (typeof TRACKER_READ_KINDS)[number];

export const workItemLinearRead = pgTable(
  "work_item_linear_read",
  {
    itemId: text("item_id")
      .notNull()
      .references(() => workItem.id),
    kind: text({ enum: TRACKER_READ_KINDS }).notNull(),
    valueJson: jsonb("value_json").notNull(),
    readAt: bigint("read_at", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.itemId, table.kind],
      name: "work_item_linear_read_item_id_kind_pk",
    }),
    check(
      "work_item_linear_read_check_1",
      sql`kind IN ('project_overview','repository_hints','repository_suggestions')`,
    ),
  ],
);

export const delegationReconciliation = pgTable("delegation_reconciliation", {
  delegationId: text("delegation_id").primaryKey(),
  changes: bigint({ mode: "number" }).default(0).notNull(),
  reconciledChanges: bigint("reconciled_changes", { mode: "number" }).default(0).notNull(),
  reconciledAt: bigint("reconciled_at", { mode: "number" }),
});

export const delegationScope = pgTable(
  "delegation_scope",
  {
    delegationId: text("delegation_id").primaryKey(),
    scope: text().notNull(),
  },
  () => [check("delegation_scope_check_1", sql`scope IN ('issue','children')`)],
);

export const parentDelegation = pgTable(
  "parent_delegation",
  {
    delegationId: text("delegation_id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    organizationId: text("organization_id").notNull(),
    parentIssueId: text("parent_issue_id").notNull(),
    parentIdentifier: text("parent_identifier").notNull(),
    title: text().notNull(),
    sessionId: text("session_id")
      .notNull()
      .$defaultFn(() => ulid()),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => workspaceUser.id),
    edges: jsonb().notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    stoppedAt: bigint("stopped_at", { mode: "number" }),
    lastError: text("last_error"),
  },
  (table) => [
    uniqueIndex("parent_delegation_active")
      .on(table.workspaceId, table.parentIssueId)
      .where(sql`stopped_at IS NULL`),
    index("parent_delegation_session").on(table.sessionId),
  ],
);

export const parentDelegationIssue = pgTable(
  "parent_delegation_issue",
  {
    parentDelegationId: text("parent_delegation_id")
      .notNull()
      .references(() => parentDelegation.delegationId),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    issueId: text("issue_id").notNull(),
    identifier: text().notNull(),
    title: text().notNull(),
    url: text(),
    position: bigint({ mode: "number" }).notNull(),
    sessionId: text("session_id"),
    delegationId: text("delegation_id"),
    releasedAt: bigint("released_at", { mode: "number" }),
  },
  (table) => [
    primaryKey({
      columns: [table.parentDelegationId, table.issueId],
      name: "parent_delegation_issue_parent_delegation_id_issue_id_pk",
    }),
    unique().on(table.sessionId),
    uniqueIndex("parent_delegation_issue_active")
      .on(table.workspaceId, table.issueId)
      .where(sql`released_at IS NULL`),
    index("parent_delegation_issue_delegation").on(table.delegationId),
  ],
);

export const workItemEvent = pgTable(
  "work_item_event",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    itemId: text("item_id")
      .notNull()
      .references(() => workItem.id),
    version: bigint({ mode: "number" }).notNull(),
    at: bigint({ mode: "number" }).notNull(),
    fromState: text("from_state", { enum: WORK_ITEM_STATES }).notNull(),
    toState: text("to_state", { enum: WORK_ITEM_STATES }).notNull(),
    /* Invariant: At which of its four steps the work was, and where the event brought it. Null before the agent begins. */
    fromStep: text("from_step", { enum: WORK_STEPS }),
    toStep: text("to_step", { enum: WORK_STEPS }),
    event: text().notNull(),
    kind: text({ enum: WORK_ITEM_EVENT_KINDS }).default("transition").notNull(),
    reason: text(),
    payloadDigest: text("payload_digest"),
    actor: text(),
  },
  (table) => [
    unique().on(table.itemId, table.version),
    check("work_item_event_check_1", sql`kind IN ('transition','restart','ask')`),
    check(
      "work_item_event_check_2",
      sql`kind<>'restart' OR reason IN ('findings','ci','review','conflict','follow_up','answer')`,
    ),
    check("work_item_event_check_3", sql`kind<>'ask' OR reason IS NOT NULL`),
    check(
      "work_item_event_from_step",
      sql`${table.fromStep} IN ('implement', 'closeout', 'pull_request', 'merge')`,
    ),
    check(
      "work_item_event_to_step",
      sql`${table.toStep} IN ('implement', 'closeout', 'pull_request', 'merge')`,
    ),
    check(
      "work_item_event_from_state",
      sql`${table.fromState} IN ('planning', 'proposed', 'queued', 'running', 'paused', 'awaiting_input', 'recovering', 'verifying', 'failed', 'merge_queue', 'manual', 'completed', 'merged', 'cancelled')`,
    ),
    check(
      "work_item_event_to_state",
      sql`${table.toState} IN ('planning', 'proposed', 'queued', 'running', 'paused', 'awaiting_input', 'recovering', 'verifying', 'failed', 'merge_queue', 'manual', 'completed', 'merged', 'cancelled')`,
    ),
  ],
);

export const workItem = pgTable(
  "work_item",
  {
    id: text().primaryKey(),
    delegationId: text("delegation_id").notNull(),
    linearIssueId: text("linear_issue_id"),
    linearIdentifier: text("linear_identifier"),
    sessionId: text("session_id")
      .notNull()
      .$defaultFn(() => ulid()),
    issueProvider: text("issue_provider"),
    issueExternalId: text("issue_external_id"),
    issueKey: text("issue_key"),
    issueUrl: text("issue_url"),
    issueInstance: text("issue_instance"),
    pawsKey: text("paws_key"),
    parentItemId: text("parent_item_id").references((): AnyPgColumn => workItem.id),
    title: text().notNull(),
    state: text({ enum: WORK_ITEM_STATES }).notNull(),
    branchName: text("branch_name").notNull(),
    position: bigint({ mode: "number" }).notNull(),
    version: bigint({ mode: "number" }).default(0).notNull(),
    taskKey: text("task_key"),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    archivedAt: bigint("archived_at", { mode: "number" }),
    checkpoint: jsonb(),
    recoveryAttempts: bigint("recovery_attempts", { mode: "number" }).default(0).notNull(),
    awakeMs: bigint("awake_ms", { mode: "number" }).default(0).notNull(),
    lastMonoMs: bigint("last_mono_ms", { mode: "number" }),
    turnCount: bigint("turn_count", { mode: "number" }).default(0).notNull(),
    maxAwakeMs: bigint("max_awake_ms", { mode: "number" }).default(2700000).notNull(),
    cancelRequested: bigint("cancel_requested", { mode: "number" }).default(0).notNull(),
    sessionKey: text("session_key"),
    currentRunId: text("current_run_id"),
    brief: jsonb(),
    acceptanceSnapshot: jsonb("acceptance_snapshot").$type<AcceptanceSnapshot>(),
    ownerUserId: text("owner_user_id").references(() => workspaceUser.id),
    /* Invariant: Set once, when Paws first asks for the item's VM. Null means that no VM was asked for yet. */
    paidBy: text("paid_by", { enum: ["member", "workspace"] }),
    delegatedBy: text("delegated_by"),
    resumedAt: bigint("resumed_at", { mode: "number" }),
    acceptedHead: text("accepted_head"),
    /* Invariant: Set when the item gets its repository, and never changed after that. */
    delivery: text({ enum: DELIVERIES }).default("merge").notNull(),
    /* Invariant: The commit the owner accepted. Null until then, and always null for `merge`. */
    deliveredHead: text("delivered_head"),
    agentMs: bigint("agent_ms", { mode: "number" }).default(0).notNull(),
    closeoutMs: bigint("closeout_ms", { mode: "number" }).default(0).notNull(),
    waitingMs: bigint("waiting_ms", { mode: "number" }).default(0).notNull(),
    recheckMs: bigint("recheck_ms", { mode: "number" }).default(0).notNull(),
    projectId: text("project_id"),
    projectName: text("project_name"),
    teamId: text("team_id"),
    teamName: text("team_name"),
    labels: jsonb().$type<string[]>().default([]).notNull(),
    /* Invariant: How a saved proposal is ranked before start. Null means normal and is unrelated to scheduling. */
    proposedPriority: text("proposed_priority"),
    implementMs: bigint("implement_ms", { mode: "number" }).default(0).notNull(),
    fixMs: bigint("fix_ms", { mode: "number" }).default(0).notNull(),
    maxFixMs: bigint("max_fix_ms", { mode: "number" }).default(0).notNull(),
    maxCloseoutMs: bigint("max_closeout_ms", { mode: "number" }).default(0).notNull(),
  },
  (table) => [
    unique().on(table.taskKey),
    uniqueIndex("work_item_active_issue")
      .on(table.linearIssueId)
      .where(sql`state NOT IN ('completed','merged','cancelled')`),
    uniqueIndex("work_item_active_issue_ref")
      .on(table.issueProvider, table.issueExternalId)
      .where(
        sql`issue_external_id IS NOT NULL AND state NOT IN ('completed','merged','cancelled')`,
      ),
    uniqueIndex("work_item_paws_key")
      .on(table.pawsKey)
      .where(sql`paws_key IS NOT NULL`),
    index("work_item_session").on(table.sessionId),
    check("work_item_paid_by", sql`paid_by IN ('member','workspace')`),
    index("work_item_parent").on(table.parentItemId),
    index("work_item_delegation_position").on(table.delegationId, table.position),
    check(
      "work_item_issue_ref",
      sql`(issue_provider IS NULL) = (issue_external_id IS NULL) AND (issue_provider IS NULL) = (issue_key IS NULL)`,
    ),
    check(
      "work_item_check_1",
      sql`state IN ( 'planning', 'proposed', 'queued', 'running', 'paused', 'awaiting_input', 'recovering', 'verifying', 'failed', 'merge_queue', 'manual', 'completed', 'merged', 'cancelled' )`,
    ),
    check("work_item_delivery", sql`delivery IN ('merge', 'local_branch')`),
    check("work_item_delivered_head", sql`delivered_head IS NULL OR delivery = 'local_branch'`),
    check(
      "work_item_proposed_priority",
      sql`proposed_priority IS NULL OR proposed_priority IN ('high', 'normal', 'low')`,
    ),
  ],
);

export const pawsKeyCounter = pgTable(
  "paws_key_counter",
  {
    prefix: text().primaryKey(),
    last: bigint({ mode: "number" }).notNull(),
  },
  () => [check("paws_key_counter_last", sql`last > 0`)],
);

export const itemBranchState = pgTable(
  "item_branch_state",
  {
    itemId: text("item_id")
      .primaryKey()
      .references(() => workItem.id),
    runId: text("run_id").notNull(),
    head: text().notNull(),
    base: text().notNull(),
    commits: bigint({ mode: "number" }).notNull(),
    recordedAt: bigint("recorded_at", { mode: "number" }).notNull(),
  },
  () => [check("item_branch_state_check_1", sql`commits >= 0`)],
);

export const itemCandidate = pgTable("item_candidate", {
  itemId: text("item_id")
    .primaryKey()
    .references(() => workItem.id),
  sha: text().notNull(),
  branch: text().notNull(),
  recordedAt: bigint("recorded_at", { mode: "number" }).notNull(),
});

export const itemPullRequest = pgTable(
  "item_pull_request",
  {
    itemId: text("item_id")
      .primaryKey()
      .references(() => workItem.id),
    pullNumber: bigint("pull_number", { mode: "number" }).notNull(),
    pullUrl: text("pull_url"),
    openedAt: bigint("opened_at", { mode: "number" }).notNull(),
    publishedHead: text("published_head"),
    draft: integer("draft").notNull().default(0),
    readyMarkedAt: bigint("ready_marked_at", { mode: "number" }),
    openFindingsLine: text("open_findings_line"),
  },
  () => [check("item_pull_request_check_1", sql`pull_number > 0`)],
);

export const waitRecord = pgTable(
  "wait_record",
  {
    itemId: text("item_id")
      .notNull()
      .references(() => workItem.id),
    reason: text().$type<WaitReason>().notNull(),
    itemState: text("item_state", { enum: WORK_ITEM_STATES }).notNull(),
    /* Invariant: The step that waits. Null for work that nobody started. */
    step: text({ enum: WORK_STEPS }),
    line: text().notNull(),
    detail: jsonb().$type<Record<string, unknown>>().notNull(),
    since: bigint({ mode: "number" }).notNull(),
    lookAt: bigint("look_at", { mode: "number" }),
    deadlineAt: bigint("deadline_at", { mode: "number" }),
    atDeadline: text("at_deadline", { enum: DEADLINE_ACTIONS }),
    questionId: text("question_id").references(() => question.id),
  },
  (table) => [
    primaryKey({ columns: [table.itemId, table.reason] }),
    index("wait_record_question").on(table.questionId),
    check(
      "wait_record_deadline",
      sql`(deadline_at IS NULL) = (at_deadline IS NULL) AND at_deadline IN ('ask','retry','fail')`,
    ),
    check(
      "wait_record_item_state",
      sql`${table.itemState} IN ('planning', 'proposed', 'queued', 'running', 'paused', 'awaiting_input', 'recovering', 'verifying', 'failed', 'merge_queue', 'manual', 'completed', 'merged', 'cancelled')`,
    ),
    check(
      "wait_record_step",
      sql`${table.step} IN ('implement', 'closeout', 'pull_request', 'merge')`,
    ),
    check("wait_record_at_deadline", sql`${table.atDeadline} IN ('ask', 'retry', 'fail')`),
  ],
);

export const itemWait = pgTable(
  "item_wait",
  {
    itemId: text("item_id")
      .notNull()
      .references(() => workItem.id),
    kind: text({ enum: ["queue", "item"] }).notNull(),
    version: bigint({ mode: "number" }).notNull(),
    since: bigint({ mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.itemId, table.kind], name: "item_wait_item_id_kind_pk" }),
    check("item_wait_check_1", sql`kind IN ('queue','item')`),
  ],
);

export const workItemTask = pgTable(
  "work_item_task",
  {
    itemId: text("item_id")
      .primaryKey()
      .references(() => workItem.id),
    mode: text().notNull(),
    response: text(),
    generation: bigint({ mode: "number" }).default(0).notNull(),
    repositoryContext: integer("repository_context").default(0).notNull(),
  },
  () => [
    check("work_item_task_check_1", sql`mode IN ('code', 'answer', 'artifact', 'plan')`),
    check("work_item_task_check_2", sql`repository_context IN (0,1)`),
  ],
);

export const itemHold = pgTable(
  "item_hold",
  {
    itemId: text("item_id")
      .primaryKey()
      .references(() => workItem.id),
    reason: text(),
    blockers: jsonb().notNull(),
    files: jsonb().default([]).notNull(),
    overlapSince: bigint("overlap_since", { mode: "number" }),
    pinnedRunnerId: text("pinned_runner_id"),
    pinnedSince: bigint("pinned_since", { mode: "number" }),
  },
  () => [
    check(
      "item_hold_check_1",
      sql`reason IN ('blocked','project','reconciling','snapshot','cap','slot','workspace','overlap','paused')`,
    ),
  ],
);

export const startupPause = pgTable("startup_pause", {
  repository: text().primaryKey(),
  failures: jsonb().default([]).notNull(),
  line: text(),
  since: bigint({ mode: "number" }),
  probeAt: bigint("probe_at", { mode: "number" }).default(0).notNull(),
  probeItemId: text("probe_item_id"),
});

export const closeoutCheckHold = pgTable(
  "closeout_check_hold",
  {
    repository: text().notNull(),
    checkId: text("check_id").notNull(),
    failures: jsonb().default([]).notNull(),
    line: text(),
    context: text(),
    probeJobId: bigint("probe_job_id", { mode: "number" }),
    probeAt: bigint("probe_at", { mode: "number" }).default(0).notNull(),
  },
  (table) => [primaryKey({ columns: [table.repository, table.checkId] })],
);

export const itemHoldInterval = pgTable(
  "item_hold_interval",
  {
    id: text().primaryKey(),
    itemId: text("item_id")
      .notNull()
      .references(() => workItem.id),
    reason: text().notNull(),
    blockers: jsonb().notNull(),
    files: jsonb().notNull(),
    startedAt: bigint("started_at", { mode: "number" }).notNull(),
    endedAt: bigint("ended_at", { mode: "number" }),
  },
  (table) => [
    uniqueIndex("item_hold_interval_open")
      .on(table.itemId)
      .where(sql`ended_at IS NULL`),
    index("item_hold_interval_ended").on(table.endedAt),
    index("item_hold_interval_started").on(table.startedAt),
  ],
);

export const itemPhaseObservation = pgTable(
  "item_phase_observation",
  {
    itemId: text("item_id")
      .notNull()
      .references(() => workItem.id, { onDelete: "cascade" }),
    operationId: text("operation_id").notNull(),
    source: text().notNull(),
    code: text().notNull(),
    itemVersion: bigint("item_version", { mode: "number" }).notNull(),
    runId: text("run_id"),
    generation: bigint({ mode: "number" }),
    context: jsonb().default({}).notNull(),
    startedAt: bigint("started_at", { mode: "number" }).notNull(),
    lastSignalAt: bigint("last_signal_at", { mode: "number" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.itemId, table.operationId] })],
);

export const itemContinuation = pgTable(
  "item_continuation",
  {
    itemId: text("item_id")
      .primaryKey()
      .references(() => workItem.id),
    previousItemId: text("previous_item_id")
      .notNull()
      .references(() => workItem.id),
    branch: text().notNull(),
  },
  (table) => [
    index("item_continuation_previous").on(table.previousItemId),
    check("item_continuation_check_1", sql`branch LIKE 'paws/%'`),
  ],
);

export const restartHold = pgTable("restart_hold", {
  itemId: text("item_id")
    .primaryKey()
    .references(() => workItem.id, { onDelete: "cascade" }),
  sessionId: text("session_id").notNull(),
  requestedAt: bigint("requested_at", { mode: "number" }).notNull(),
});

export const FALLBACK_OUTCOMES = ["failed", "handed_over", "usage_limit"] as const;
export type FallbackOutcome = (typeof FALLBACK_OUTCOMES)[number];

export const runFallbackAttempt = pgTable(
  "run_fallback_attempt",
  {
    runId: text("run_id")
      .notNull()
      .references(() => run.id, { onDelete: "cascade" }),
    callId: text("call_id").notNull(),
    ordinal: bigint({ mode: "number" }).notNull(),
    policyKey: text("policy_key").notNull(),
    outcome: text({ enum: FALLBACK_OUTCOMES }).notNull(),
    runnerId: text("runner_id").notNull(),
    generation: bigint({ mode: "number" }).notNull(),
    excludedKey: text("excluded_key").notNull(),
    failure: jsonb("failure").$type<{ where: string; reason: string; category: string | null }>(),
    accountId: text("account_id"),
    bindingId: text("binding_id"),
    recordedAt: bigint("recorded_at", { mode: "number" }).notNull(),
    closedAt: bigint("closed_at", { mode: "number" }),
  },
  (table) => [
    primaryKey({
      columns: [table.runId, table.callId, table.ordinal],
      name: "run_fallback_attempt_run_id_call_id_ordinal_pk",
    }),
    uniqueIndex("run_fallback_attempt_open")
      .on(
        table.runId,
        table.callId,
        table.runnerId,
        table.generation,
        table.excludedKey,
        table.outcome,
      )
      .where(sql`closed_at IS NULL`),
    check("run_fallback_attempt_check_1", sql`length(call_id) BETWEEN 1 AND 300`),
    check("run_fallback_attempt_check_2", sql`ordinal BETWEEN 1 AND 256`),
    check("run_fallback_attempt_check_3", sql`length(policy_key) BETWEEN 1 AND 2000`),
    check("run_fallback_attempt_check_4", sql`outcome IN ('failed','handed_over','usage_limit')`),
    check("run_fallback_attempt_check_5", sql`generation>=0`),
    check("run_fallback_attempt_check_6", sql`length(excluded_key)<=300`),
  ],
);

export const itemBlockerCheck = pgTable("item_blocker_check", {
  itemId: text("item_id")
    .primaryKey()
    .references(() => workItem.id, { onDelete: "cascade" }),
  checkedAt: bigint("checked_at", { mode: "number" }).notNull(),
});

export const ITEM_CI_RUN_STATUSES = ["queued", "in_progress", "completed"] as const;
export type ItemCiRunStatus = (typeof ITEM_CI_RUN_STATUSES)[number];

export const itemCiRun = pgTable(
  "item_ci_run",
  {
    itemId: text("item_id")
      .notNull()
      .references(() => workItem.id, { onDelete: "cascade" }),
    head: text().notNull(),
    kind: text({ enum: ITEM_CI_RUN_KINDS }).notNull(),
    runId: bigint("run_id", { mode: "number" }).notNull(),
    attempt: integer().notNull(),
    status: text({ enum: ITEM_CI_RUN_STATUSES }).notNull(),
    conclusion: text(),
    updatedAt: text("updated_at").notNull(),
    completedAt: text("completed_at"),
    url: text().notNull(),
    failedJobs: jsonb("failed_jobs").$type<import("../ci-runs").CiFailedJob[]>(),
  },
  (t) => [
    primaryKey({ columns: [t.itemId, t.head, t.kind] }),
    check("item_ci_run_kind", sql`${t.kind} IN ('candidate', 'pull_request')`),
    check("item_ci_run_status", sql`${t.status} IN ('queued', 'in_progress', 'completed')`),
  ],
);

export const workResultSeen = pgTable(
  "work_result_seen",
  {
    userId: text("user_id")
      .notNull()
      .references(() => workspaceUser.id, { onDelete: "cascade" }),
    itemId: text("item_id")
      .notNull()
      .references(() => workItem.id, { onDelete: "cascade" }),
    seenAt: bigint("seen_at", { mode: "number" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.itemId] })],
);

export const workCommit = pgTable(
  "work_commit",
  {
    workspaceId: text("workspace_id").notNull(),
    repository: text().notNull(),
    sha: text().notNull(),
    itemId: text("item_id")
      .notNull()
      .references(() => workItem.id),
    kind: text({ enum: ["candidate", "merged"] }).notNull(),
    at: bigint({ mode: "number" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.repository, t.sha, t.itemId] }),
    check("work_commit_kind", sql`kind in ('candidate', 'merged')`),
  ],
);

export const acceptanceDecision = pgTable(
  "acceptance_decision",
  {
    itemId: text("item_id")
      .notNull()
      .references(() => workItem.id),
    pointHash: text("point_hash").notNull(),
    decision: text({ enum: ["counts_as_met", "not_needed"] }).notNull(),
    byUserId: text("by_user_id")
      .notNull()
      .references(() => workspaceUser.id),
    at: bigint({ mode: "number" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.itemId, t.pointHash] }),
    check("acceptance_choice", sql`decision in ('counts_as_met','not_needed')`),
  ],
);
