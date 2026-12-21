import { eq, sql } from "drizzle-orm";
import { type Q, type Steps } from "./db";

/** The source name the Linear plugin's install uses. */
export const LINEAR_SOURCE = "linear";

/**
 * Copy what Paws stores about a workspace's Linear connection into the storage the Linear source
 * plugin owns, and return the install it went to. Migration 0175 runs this once for every
 * workspace; the switch to the plugin runs it again just before, so the copy is current. A second
 * run never moves a cursor or a budget window back and keeps mappings and links the plugin made.
 * It returns null, and copies nothing, for a workspace without a Linear organization or whose
 * Linear install is disconnected, connecting or connected to another organization.
 */
export function* copyLinearStateToPluginSteps(
  q: Q,
  workspaceId: string,
  now: number,
): Steps<string | null> {
  const { workspace } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        installId: sql<
          string | null
        >`copy_linear_state_to_plugin(${workspace.id}, ${Math.floor(now)}::bigint)`,
      })
      .from(workspace)
      .where(eq(workspace.id, workspaceId)),
  );
  return row?.installId ?? null;
}

/**
 * What happens to each piece of Linear-named storage before the old Linear code and tables go:
 *
 * - `neutral`: core keeps the fact under a source-neutral name, written beside the old one.
 * - `plugin`: copied into the Linear plugin's storage (install, cursors, values, id mappings,
 *   budgets, linked identities) by migration 0175 and again at the switch.
 * - `rebuilt`: a cache, a record of what was posted, or short-lived bookkeeping. Not copied; the
 *   plugin reads Linear again or keeps its own from the switch on.
 * - `rename`: Paws' own data that only carries a Linear name. It stays in core and is renamed,
 *   with its data kept, when the old Linear tables go.
 */
export type LinearStateDecision = "neutral" | "plugin" | "rebuilt" | "rename";

export type LinearStateEntry = { decision: LinearStateDecision; where: string };

/** Every table whose name says Linear. The removal of the old Linear tables works from this list. */
export const LINEAR_TABLES: Readonly<Record<string, LinearStateEntry>> = {
  linear_access_event: {
    decision: "rebuilt",
    where: "Delivery dedupe kept 30 days; the plugin dedupes through issue_provider_event.",
  },
  linear_activity_snapshot: { decision: "rebuilt", where: "Cache of a session's activities." },
  linear_app_revocation: {
    decision: "rebuilt",
    where: "Connection state; the install's state and a fresh check replace it.",
  },
  linear_artifact: { decision: "rebuilt", where: "Record of files posted to Linear." },
  linear_artifact_attempt: { decision: "rebuilt", where: "Upload attempts in flight." },
  linear_artifact_upload: { decision: "rebuilt", where: "Upload attempts in flight." },
  linear_artifact_upload_grant: { decision: "rebuilt", where: "Short-lived upload grants." },
  linear_comment: {
    decision: "plugin",
    where: "issue_source_id kind comment: comment id to issue id.",
  },
  linear_conversation: { decision: "rebuilt", where: "Conversation history read from Linear." },
  linear_conversation_entry: {
    decision: "rebuilt",
    where: "Conversation history read from Linear.",
  },
  linear_installation_permission: {
    decision: "rebuilt",
    where: "Permissions the plugin checks again with its own token.",
  },
  linear_issue_context: { decision: "rebuilt", where: "Cache of an issue's text and links." },
  linear_item_request: { decision: "rebuilt", where: "Per-item request count for metrics." },
  linear_project_team: { decision: "rebuilt", where: "Cache of the teams of a Linear project." },
  linear_request_budget: {
    decision: "plugin",
    where: "issue_source_budget requests; its hold and limit as value requests-hold.",
  },
  linear_request_reservation: { decision: "rebuilt", where: "Reservations live five minutes." },
  linear_session: {
    decision: "plugin",
    where: "issue_source_id kind session; core keeps the id as work_item.session_id (0164).",
  },
  linear_session_cleanup_block: {
    decision: "rebuilt",
    where: "Held only while a session's cleanup runs.",
  },
  linear_session_context: { decision: "rebuilt", where: "Cache of a session's prompt context." },
  linear_stop_receipt: { decision: "rebuilt", where: "Receipts of stops already answered." },
  linear_task_delegation: {
    decision: "plugin",
    where: "Value delegation:<item>:<issue> with the team, app user and human actor.",
  },
  linear_team_access: {
    decision: "rebuilt",
    where: "Team access the plugin checks again with its own token.",
  },
  linear_turn: {
    decision: "rebuilt",
    where: "Prompts waiting for a turn; dedupe moves with the inbox keys.",
  },
  work_item_linear_read: { decision: "rebuilt", where: "Cache of what an item read from Linear." },
};

/** Every column outside those tables whose name says Linear, keyed `table.column`. */
export const LINEAR_COLUMNS: Readonly<Record<string, LinearStateEntry>> = {
  "agent_usage.linear_project_id": { decision: "rename", where: "Cost history: project_id." },
  "agent_usage.linear_project_name": { decision: "rename", where: "Cost history: project_name." },
  "fix_record.linear_identifier": { decision: "rename", where: "Fix history: issue_key." },
  "infra_cost.linear_project_id": { decision: "rename", where: "Cost history: project_id." },
  "infra_cost.linear_project_name": { decision: "rename", where: "Cost history: project_name." },
  "item_dependency_snapshot.linear_states": {
    decision: "rename",
    where: "Dependency snapshot: issue_states.",
  },
  "item_dependency_snapshot.linear_identifiers": {
    decision: "rename",
    where: "Dependency snapshot: issue_keys.",
  },
  "item_filed_issue.linear_issue_id": {
    decision: "rename",
    where: "Filed follow-up issues: the issue's source id.",
  },
  "link_ask.pending_linear_choice": { decision: "rename", where: "Ask state: pending_choice." },
  "review_finding_issue.linear_issue_id": {
    decision: "rename",
    where: "Filed finding issues: the issue's source id.",
  },
  "slack_thread_note.linear_team_ids": {
    decision: "rename",
    where: "Slack notes: the source's team ids.",
  },
  "task_block.blocker_linear_issue_id": {
    decision: "rename",
    where: "Blocks: the blocker's source id.",
  },
  "task_block.blocked_linear_issue_id": {
    decision: "rename",
    where: "Blocks: the blocked issue's source id.",
  },
  "work_item.linear_issue_id": {
    decision: "neutral",
    where: "work_item.issue_external_id (0163).",
  },
  "work_item.linear_identifier": { decision: "neutral", where: "work_item.issue_key (0163)." },
  "work_item.linear_project_id": { decision: "rename", where: "Item project: project_id." },
  "work_item.linear_project_name": { decision: "rename", where: "Item project: project_name." },
  "workspace.linear_organization_id": {
    decision: "plugin",
    where: "issue_source_install.account_id of the workspace's linear install.",
  },
  "workspace_member.linear_session_detail": {
    decision: "plugin",
    where: "Value session-detail:<user id>.",
  },
  "workspace_user.linear_user_id": {
    decision: "plugin",
    where: "linked_identity of the member, linked by plugin.",
  },
};

/** Linear state kept under names that don't say Linear, in rows of shared tables. */
export const LINEAR_VALUES: Readonly<Record<string, LinearStateEntry>> = {
  "sync_cursor linear:webhook": { decision: "plugin", where: "Cursor webhook." },
  "sync_cursor linear:webhook-session": { decision: "plugin", where: "Cursor webhook-session." },
  "sync_cursor linear:webhook-missed": { decision: "plugin", where: "Cursor webhook-missed." },
  "sync_cursor linear": { decision: "plugin", where: "Cursor catch-up." },
  "sync_cursor linear.poll.due": { decision: "plugin", where: "Cursor poll-due." },
  "sync_cursor delegated:<issue>": {
    decision: "plugin",
    where: "Cursor of the same name, and its :session twin.",
  },
  "setting linear.session_done": { decision: "plugin", where: "Value session-done." },
  "setting linear_outbox_not_before": { decision: "plugin", where: "Value outbox-not-before." },
  "inbox_event dedupe_key": {
    decision: "plugin",
    where: "issue_source_id kind inbox-key: key to its session.",
  },
  "outbox target linear": {
    decision: "rebuilt",
    where: "Queued posts drain through the old code; the plugin posts its own after the switch.",
  },
  "job queues linear.*": {
    decision: "rebuilt",
    where: "Reconcile and poll jobs; the plugin schedules its own.",
  },
  "credential kind linear and secrets linear-*": {
    decision: "plugin",
    where: "Install secrets, sealed by the switch: a migration can't seal a secret.",
  },
  "workspace_bootstrap.organization_id": {
    decision: "plugin",
    where: "The install's account once the workspace exists.",
  },
};
