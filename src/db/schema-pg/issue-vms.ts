import { ISSUE_VM_STATES } from "../../core";
import {
  bigint,
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { jsonb as providerJson } from "./types";
import type { VmProviderState } from "../vm-provider";
import { sql } from "drizzle-orm";
import { workspace, workspaceUser } from "./workspace";
import { execution } from "./executions";
import { workItem } from "./items";
import { runner } from "./runners";

export type IssueVmSpec = {
  vcpus: number;
  memoryGb: number;
  diskGb: number | null;
  packages: string[];
  /* Why: The list in the repository's file that this VM was placed by, so that the issue can say where the choice came from. */
  providers?: string[];
  probeAgent?: string;
  probeProfiles?: ProbeProfile[];
};

/* Invariant: A list of these has the implementer first. */
export type ProbeProfile = { agent: string; model: string | null; effort?: string };

export type IssueVmProviderProgress = {
  generation: number;
  operation: "create" | "sleep" | "wake" | "delete";
  stage: string;
  code?: string;
  previousStage?: string;
  /* Why: The provider's own words, saved with the stage. They stay readable after the plugin is updated or removed. */
  line?: string;
  who?: "starter" | "team" | "admin" | "outside";
  act?: "plugin-settings" | "connections";
  at: number;
};

/* Why: One row for each list of agents that a VM was made with, under the sha256 of its text. VMs made with the same plugins share it. */
export const agentList = pgTable("agent_list", {
  sha256: text().primaryKey(),
  list: text().notNull(),
});

export const issueVm = pgTable(
  "issue_vm",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    /* Invariant: A VM belongs to a work item or to an execution, never to both. */
    itemId: text("item_id").references(() => workItem.id),
    executionId: text("execution_id").references(() => execution.id),
    memberUserId: text("member_user_id")
      .notNull()
      .references(() => workspaceUser.id),
    provider: text().notNull(),
    providerState: providerJson("provider_state").$type<VmProviderState>(),
    hostRunnerId: text("host_runner_id").references(() => runner.id),
    runnerId: text("runner_id").references(() => runner.id),
    state: text({ enum: ISSUE_VM_STATES }).notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    stateAt: bigint("state_at", { mode: "number" }).notNull(),
    deletedAt: bigint("deleted_at", { mode: "number" }),
    want: text().notNull().default("awake"),
    // Why: Since when Paws wants the VM awake or asleep. Null in a row from before this column.
    wantAt: bigint("want_at", { mode: "number" }),
    // Why: Null while the provider doesn't answer for the VM, then the time of its first answer.
    answersSince: bigint("answers_since", { mode: "number" }),
    operation: text(),
    deadlineAt: bigint("deadline_at", { mode: "number" }),
    generation: integer().notNull().default(0),
    failure: text(),
    // Why: Counts failed provider deletes. After a few the VM stops blocking its item and its budget place.
    deleteFailures: integer("delete_failures").notNull().default(0),
    providerProgress: jsonb("provider_progress").$type<IssueVmProviderProgress>(),
    unitRunning: boolean("unit_running"),
    unitSeenAt: bigint("unit_seen_at", { mode: "number" }),
    packagesAt: bigint("packages_at", { mode: "number" }),
    tokenMintedAt: bigint("token_minted_at", { mode: "number" }),
    spec: jsonb().$type<IssueVmSpec>(),
    // Invariant: Set when making the VM starts and never changed, so a plugin update reaches only the next VM.
    agentsSha256: text("agents_sha256").references(() => agentList.sha256),
    provisionedSize: jsonb("provisioned_size").$type<
      Omit<IssueVmSpec, "packages" | "diskGb"> & { diskGb: number }
    >(),
    providerVmId: text("provider_vm_id"),
    providerVmAt: bigint("provider_vm_at", { mode: "number" }),
    imageFallback: boolean("image_fallback"),
    releasedAt: bigint("released_at", { mode: "number" }),
  },
  (table) => [
    uniqueIndex("issue_vm_item_live")
      .on(table.itemId)
      .where(sql`state NOT IN ('deleted','failed') AND released_at IS NULL`),
    // Invariant: Deleted VMs count too, so an execution never gets a second one.
    uniqueIndex("issue_vm_execution").on(table.executionId),
    index("issue_vm_workspace_member").on(table.workspaceId, table.memberUserId),
    check("issue_vm_owner", sql`num_nonnulls(item_id, execution_id) = 1`),
    check(
      "issue_vm_state",
      sql`state IN ('creating','awake','asleep','unknown','deleting','deleted','failed')`,
    ),
    check("issue_vm_want", sql`want IN ('awake','asleep')`),
    check("issue_vm_operation", sql`operation IN ('create','wake','sleep')`),
  ],
);

export const issueVmGrant = pgTable(
  "issue_vm_grant",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    memberUserId: text("member_user_id")
      .notNull()
      .references(() => workspaceUser.id),
    limit: integer().notNull(),
    endsAt: bigint("ends_at", { mode: "number" }).notNull(),
    grantedBy: text("granted_by")
      .notNull()
      .references(() => workspaceUser.id),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    revokedAt: bigint("revoked_at", { mode: "number" }),
  },
  (table) => [
    index("issue_vm_grant_workspace_member").on(table.workspaceId, table.memberUserId),
    check("issue_vm_grant_limit", sql`"limit" BETWEEN 1 AND 50`),
  ],
);

export const issueVmAwake = pgTable(
  "issue_vm_awake",
  {
    id: text().primaryKey(),
    issueVmId: text("issue_vm_id")
      .notNull()
      .references(() => issueVm.id),
    startedAt: bigint("started_at", { mode: "number" }).notNull(),
    endedAt: bigint("ended_at", { mode: "number" }),
    hourlyUsd: doublePrecision("hourly_usd"),
  },
  (table) => [
    uniqueIndex("issue_vm_awake_open")
      .on(table.issueVmId)
      .where(sql`ended_at IS NULL`),
    index("issue_vm_awake_started").on(table.startedAt),
  ],
);

export const issueVmSpend = pgTable("issue_vm_spend", {
  workspaceId: text("workspace_id")
    .primaryKey()
    .references(() => workspace.id),
  monthlyLimitUsd: doublePrecision("monthly_limit_usd").notNull(),
  memberMonthlyLimitUsd: doublePrecision("member_monthly_limit_usd"),
  snapshots: providerJson("snapshots").$type<Record<string, string | null>>().notNull().default({}),
  // Invariant: Older processes still read these columns during rolling upgrades.
  boatSnapshot: text("boat_snapshot"),
  instaboxSnapshot: text("instabox_snapshot"),
  updatedBy: text("updated_by").references(() => workspaceUser.id),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
});

// Why: Unused since admins set one limit for each member. Dropping the table needs a decision of its own.
export const issueVmMemberSpend = pgTable(
  "issue_vm_member_spend",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    memberUserId: text("member_user_id")
      .notNull()
      .references(() => workspaceUser.id),
    monthlyLimitUsd: doublePrecision("monthly_limit_usd").notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.memberUserId] })],
);

export const issueVmOversize = pgTable(
  "issue_vm_oversize",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    repository: text().notNull(),
    vcpus: doublePrecision().notNull(),
    memoryGb: doublePrecision("memory_gb").notNull(),
    diskGb: doublePrecision("disk_gb"),
    largest: text().notNull(),
    since: bigint({ mode: "number" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.repository] })],
);

export const issueVmProviderHold = pgTable(
  "issue_vm_provider_hold",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    provider: text().notNull(),
    status: integer().notNull(),
    message: text().notNull(),
    since: bigint({ mode: "number" }).notNull(),
    until: bigint({ mode: "number" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.provider] })],
);
