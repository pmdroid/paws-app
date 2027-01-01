import {
  bigint,
  check,
  foreignKey,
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
import { workspace, workspaceMember } from "./workspace";
import { runner } from "./runners";

export const agentAccount = pgTable(
  "agent_account",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    ownerUserId: text("owner_user_id"),
    agent: text().notNull(),
    label: text().notNull(),
    enabled: integer().default(1).notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
    removedAt: bigint("removed_at", { mode: "number" }),
    concurrency: bigint({ mode: "number" }),
    position: bigint({ mode: "number" }).default(1).notNull(),
    extraUsage: integer("extra_usage").default(0).notNull(),
    auth: text({ enum: ["subscription", "api_key"] }),
    signInMethod: text("sign_in_method"),
    modelPin: text("model_pin"),
    routeRevision: bigint("route_revision", { mode: "number" }).default(0).notNull(),
    googleTermsAcceptedBy: text("google_terms_accepted_by"),
    googleTermsAcceptedAt: bigint("google_terms_accepted_at", { mode: "number" }),
  },
  (table) => [
    foreignKey({
      columns: [table.workspaceId, table.ownerUserId],
      foreignColumns: [workspaceMember.workspaceId, workspaceMember.userId],
      name: "agent_account_owner_fk",
    }),
    unique().on(table.id, table.workspaceId, table.agent),
    uniqueIndex("agent_account_label")
      .on(table.workspaceId, sql`coalesce(owner_user_id, '')`, table.agent, sql`lower(label)`)
      .where(sql`removed_at IS NULL`),
    check("agent_account_check_1", sql`length(id) BETWEEN 1 AND 128`),
    check("agent_account_check_2", sql`agent COLLATE "C" ~ '^[a-z][a-z0-9-]{0,63}$'`),
    check("agent_account_check_3", sql`length(label) BETWEEN 1 AND 80`),
    check("agent_account_check_5", sql`enabled IN (0,1)`),
    check("agent_account_check_6", sql`concurrency IS NULL OR concurrency BETWEEN 1 AND 64`),
    check("agent_account_auth_check", sql`${table.auth} IN ('subscription', 'api_key')`),
    check("agent_account_route_revision_check", sql`${table.routeRevision} >= 0`),
    check("agent_account_model_pin_check", sql`${table.modelPin} ~ '^[^[:space:]]+$'`),
    check(
      "agent_account_sign_in_method_check",
      sql`${table.signInMethod} ~ '^[a-z][a-z0-9-]{0,63}$'`,
    ),
  ],
);

export const agentAccountBinding = pgTable(
  "agent_account_binding",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    accountId: text("account_id").notNull(),
    agent: text().notNull(),
    runnerId: text("runner_id")
      .notNull()
      .references(() => runner.id),
    quotaScope: text("quota_scope").notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    removedAt: bigint("removed_at", { mode: "number" }),
  },
  (table) => [
    index("agent_binding_account").on(table.accountId),
    uniqueIndex("agent_binding_runner_account")
      .on(table.runnerId, table.accountId)
      .where(sql`removed_at IS NULL`),
    foreignKey({
      columns: [table.accountId, table.workspaceId, table.agent],
      foreignColumns: [agentAccount.id, agentAccount.workspaceId, agentAccount.agent],
      name: "agent_account_binding_account_id_workspace_id_agent_agent_account_id_workspace_id_agent_fk",
    }),
    check("agent_account_binding_check_1", sql`length(id) BETWEEN 1 AND 128`),
    check("agent_account_binding_check_3", sql`quota_scope IN ('account','unknown')`),
  ],
);

export const runnerCommandAccount = pgTable(
  "runner_command_account",
  {
    commandId: text("command_id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    runnerId: text("runner_id")
      .notNull()
      .references(() => runner.id),
    agent: text().notNull(),
    accountId: text("account_id").notNull(),
    bindingId: text("binding_id")
      .notNull()
      .references(() => agentAccountBinding.id),
    named: integer().notNull(),
    recordedAt: bigint("recorded_at", { mode: "number" }).notNull(),
    /* Invariant: The saved key that the turn started with, or null until a runner took the command. */
    keyRevision: bigint("key_revision", { mode: "number" }),
  },
  (table) => [
    index("runner_command_account_binding").on(table.bindingId),
    foreignKey({
      columns: [table.accountId, table.workspaceId, table.agent],
      foreignColumns: [agentAccount.id, agentAccount.workspaceId, agentAccount.agent],
      name: "runner_command_account_account_id_workspace_id_agent_agent_account_id_workspace_id_agent_fk",
    }),
    check("runner_command_account_check_1", sql`named IN (0,1)`),
  ],
);

export const runnerAccountCapability = pgTable(
  "runner_account_capability",
  {
    runnerId: text("runner_id")
      .primaryKey()
      .references(() => runner.id),
    protocol: bigint({ mode: "number" }).notNull(),
    bindings: jsonb().notNull(),
    reportedAt: bigint("reported_at", { mode: "number" }).notNull(),
  },
  () => [check("runner_account_capability_check_1", sql`protocol>=1`)],
);

export const ACCOUNT_HEALTH_KINDS = ["quota", "auth", "provider", "model", "runner"] as const;
export type AccountHealthKind = (typeof ACCOUNT_HEALTH_KINDS)[number];
export const ACCOUNT_HEALTH_STATES = [
  "ok",
  "low",
  "exhausted",
  "auth_required",
  "restricted",
  "unsupported_model",
  "runner_fault",
] as const;
export type AccountHealthState = (typeof ACCOUNT_HEALTH_STATES)[number];

export const agentAccountHealth = pgTable(
  "agent_account_health",
  {
    kind: text({ enum: ACCOUNT_HEALTH_KINDS }).notNull(),
    scope: text().notNull(),
    scopeId: text("scope_id").notNull(),
    model: text().default("").notNull(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    agent: text().notNull(),
    state: text({ enum: ACCOUNT_HEALTH_STATES }).notNull(),
    source: text().notNull(),
    sourceId: text("source_id").notNull(),
    bindingId: text("binding_id").references(() => agentAccountBinding.id),
    runnerId: text("runner_id").references(() => runner.id),
    observedAt: bigint("observed_at", { mode: "number" }).notNull(),
    limitsJson: text("limits_json"),
    resetsAt: bigint("resets_at", { mode: "number" }),
    nextCheckAt: bigint("next_check_at", { mode: "number" }),
    failures: bigint({ mode: "number" }).default(0).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.kind, table.scopeId, table.model],
      name: "agent_account_health_kind_scope_id_model_pk",
    }),
    index("agent_account_health_agent").on(table.workspaceId, table.agent, table.nextCheckAt),
    check(
      "agent_account_health_check_1",
      sql`kind IN ('quota','auth','provider','model','runner')`,
    ),
    check("agent_account_health_check_2", sql`scope IN ('account','binding','provider')`),
    check("agent_account_health_check_3", sql`length(scope_id) BETWEEN 1 AND 300`),
    check("agent_account_health_check_4", sql`length(model)<=200`),
    check("agent_account_health_check_5", sql`agent COLLATE "C" ~ '^[a-z][a-z0-9-]{0,63}$'`),
    check(
      "agent_account_health_check_6",
      sql`state IN ('ok','low','exhausted','auth_required','restricted','unsupported_model','runner_fault')`,
    ),
    check(
      "agent_account_health_check_7",
      sql`source IN ('result','login_check','sign_in','resume')`,
    ),
    check("agent_account_health_check_8", sql`length(source_id) BETWEEN 1 AND 200`),
    check("agent_account_health_check_9", sql`failures BETWEEN 0 AND 1000`),
    check("agent_account_health_check_10", sql`(kind='provider')=(scope='provider')`),
    check("agent_account_health_check_11", sql`kind='model' OR model=''`),
  ],
);

export const agentAccountCredential = pgTable("agent_account_credential", {
  accountId: text("account_id")
    .primaryKey()
    .references(() => agentAccount.id),
  agent: text().notNull(),
  ciphertext: text().notNull(),
  version: bigint({ mode: "number" }).notNull(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  refreshLease: jsonb("refresh_lease").$type<{
    id: string;
    runnerId: string;
    commandId: string;
    version: number;
    expiresAt: number;
  }>(),
  runnerId: text("runner_id").references(() => runner.id),
});
