import {
  bigint,
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { jsonb } from "./types";
import { workspace, workspaceMember, workspaceUser } from "./workspace";

export const ISSUE_SOURCE_INSTALL_STATES = ["disconnected", "connecting", "connected"] as const;
export type IssueSourceInstallState = (typeof ISSUE_SOURCE_INSTALL_STATES)[number];

/* Invariant: One row per source plugin a workspace has settings for or has connected: at most one install of each source per workspace. `instance` names the install in its webhook address and its events. The row stays when the workspace disconnects, so its settings and its address survive. */
export const issueSourceInstall = pgTable(
  "issue_source_install",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    source: text().notNull(),
    instance: text().notNull(),
    state: text({ enum: ISSUE_SOURCE_INSTALL_STATES }).notNull(),
    config: jsonb(),
    accountId: text("account_id"),
    accountName: text("account_name"),
    connectStateHash: text("connect_state_hash"),
    connectExpiresAt: bigint("connect_expires_at", { mode: "number" }),
    connectedBy: text("connected_by").references(() => workspaceUser.id),
    connectedAt: bigint("connected_at", { mode: "number" }),
    revokedAt: bigint("revoked_at", { mode: "number" }),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [
    uniqueIndex("issue_source_install_workspace_source").on(table.workspaceId, table.source),
    uniqueIndex("issue_source_install_instance").on(table.instance),
    uniqueIndex("issue_source_install_connect_state").on(table.connectStateHash),
    check("issue_source_install_state", sql`state IN ('disconnected', 'connecting', 'connected')`),
    check("issue_source_install_account", sql`state <> 'connected' OR account_id IS NOT NULL`),
    check(
      "issue_source_install_connecting",
      sql`(state = 'connecting') = (connect_state_hash IS NOT NULL)`,
    ),
  ],
);

export const issueSourceState = pgTable(
  "issue_source_state",
  {
    installId: text("install_id")
      .notNull()
      .references(() => issueSourceInstall.id, { onDelete: "cascade" }),
    area: text().notNull(),
    key: text().notNull(),
    value: jsonb(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.installId, table.area, table.key],
      name: "issue_source_state_pk",
    }),
    check("issue_source_state_area", sql`area IN ('cursor', 'value', 'secret')`),
  ],
);

export const issueSourceId = pgTable(
  "issue_source_id",
  {
    installId: text("install_id")
      .notNull()
      .references(() => issueSourceInstall.id, { onDelete: "cascade" }),
    kind: text().notNull(),
    externalId: text("external_id").notNull(),
    localId: text("local_id").notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.installId, table.kind, table.externalId],
      name: "issue_source_id_pk",
    }),
    index("issue_source_id_local").on(table.installId, table.kind, table.localId),
  ],
);

export const issueSourceBudget = pgTable(
  "issue_source_budget",
  {
    installId: text("install_id")
      .notNull()
      .references(() => issueSourceInstall.id, { onDelete: "cascade" }),
    name: text().notNull(),
    windowStart: bigint("window_start", { mode: "number" }).notNull(),
    spent: integer().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.installId, table.name], name: "issue_source_budget_pk" }),
    check("issue_source_budget_spent", sql`spent >= 0`),
  ],
);

export const linkedIdentity = pgTable(
  "linked_identity",
  {
    installId: text("install_id")
      .notNull()
      .references(() => issueSourceInstall.id, { onDelete: "cascade" }),
    externalId: text("external_id").notNull(),
    workspaceId: text("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    linkedBy: text("linked_by").notNull(),
    linkedAt: bigint("linked_at", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.installId, table.externalId], name: "linked_identity_pk" }),
    foreignKey({
      name: "linked_identity_member_fk",
      columns: [table.workspaceId, table.userId],
      foreignColumns: [workspaceMember.workspaceId, workspaceMember.userId],
    }),
    index("linked_identity_member").on(table.workspaceId, table.userId),
    check("linked_identity_linked_by", sql`linked_by IN ('email', 'connect', 'plugin')`),
  ],
);
