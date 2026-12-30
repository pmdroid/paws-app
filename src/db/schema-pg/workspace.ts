import {
  bigint,
  check,
  foreignKey,
  integer,
  pgTable,
  primaryKey,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { jsonb } from "./types";
import { sql } from "drizzle-orm";
import { linearSession } from "./linear";

/* Invariant: One row for the whole Paws, not one per workspace. A trigger refuses a change from connected back to local and a delete. No row means that Paws was never opened. */
export const workspaceMode = pgTable(
  "workspace_mode",
  {
    id: integer().primaryKey().default(1),
    mode: text().$type<"local" | "connected">().notNull(),
    /* Invariant: Set once Paws found that people sign in with Linear. A workspace decides before it. Null means GitHub, the default. */
    signIn: text("sign_in").$type<"linear">(),
  },
  () => [
    check("workspace_mode_one_row", sql`id = 1`),
    check("workspace_mode_value", sql`mode IN ('local','connected')`),
    check("workspace_mode_sign_in", sql`sign_in = 'linear'`),
  ],
);

export const workspace = pgTable(
  "workspace",
  {
    id: text().primaryKey(),
    linearOrganizationId: text("linear_organization_id"),
    name: text().notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    pullRequestReady: text("pull_request_ready").notNull().default("green_and_quiet"),
    pullRequestQuietMinutes: integer("pull_request_quiet_minutes").notNull().default(10),
    findingGroupingOff: integer("finding_grouping_off").notNull().default(0),
  },
  (table) => [
    check(
      "workspace_ready_mode",
      sql`pull_request_ready IN ('green_and_quiet','checks_passed','never')`,
    ),
    check("workspace_quiet_minutes", sql`pull_request_quiet_minutes BETWEEN 1 AND 120`),
    unique().on(table.linearOrganizationId),
  ],
);

export const workspaceUser = pgTable(
  "workspace_user",
  {
    id: text().primaryKey(),
    linearUserId: text("linear_user_id"),
    /* Invariant: The GitHub account a person signs in with when Paws runs without Linear. */
    githubId: bigint("github_id", { mode: "number" }),
    name: text().notNull(),
    email: text().notNull(),
    /* Invariant: 1 for the one owner of a local Paws, who has no outside sign-in. */
    localOwner: integer("local_owner").notNull().default(0),
  },
  (table) => [
    unique().on(table.linearUserId),
    uniqueIndex("workspace_user_github_id").on(table.githubId),
    uniqueIndex("workspace_user_one_local_owner")
      .on(table.localOwner)
      .where(sql`local_owner = 1`),
    check("workspace_user_local_owner", sql`local_owner IN (0,1)`),
    check(
      "workspace_user_sign_in",
      sql`linear_user_id IS NOT NULL OR github_id IS NOT NULL OR local_owner = 1`,
    ),
    check("workspace_user_github_id_positive", sql`github_id > 0`),
  ],
);

export const workspaceMember = pgTable(
  "workspace_member",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    userId: text("user_id")
      .notNull()
      .references(() => workspaceUser.id),
    role: text().notNull(),
    source: text().notNull(),
    active: integer().notNull(),
    checkedAt: bigint("checked_at", { mode: "number" }).notNull(),
    manualRole: text("manual_role"),
    revokedAt: bigint("revoked_at", { mode: "number" }),
    revokedBy: text("revoked_by").references(() => workspaceUser.id),
    pullRequestReady: text("pull_request_ready"),
    pullRequestQuietMinutes: integer("pull_request_quiet_minutes"),
    linearSessionDetail: text("linear_session_detail"),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.userId],
      name: "workspace_member_workspace_id_user_id_pk",
    }),
    check(
      "workspace_member_ready_mode",
      sql`pull_request_ready IN ('green_and_quiet','checks_passed','never')`,
    ),
    check("workspace_member_quiet_minutes", sql`pull_request_quiet_minutes BETWEEN 1 AND 120`),
    check("workspace_member_check_1", sql`role IN ('owner','admin','member','observer')`),
    check("workspace_member_check_2", sql`source IN ('linear','manual','invite','local')`),
    check("workspace_member_check_3", sql`active IN (0,1)`),
    check("workspace_member_check_4", sql`manual_role IN ('owner','admin','member','observer')`),
    check(
      "workspace_member_check_5",
      sql`linear_session_detail IN ('quiet','standard','detailed')`,
    ),
  ],
);

/* Invariant: What one person or one repository set for a plugin. The workspace's own values are in the table `setting`. */
export const pluginScopedValue = pgTable(
  "plugin_scoped_value",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    pluginId: text("plugin_id").notNull(),
    scope: text().$type<"member" | "repository">().notNull(),
    /* Invariant: A user's ID or a repository's, by `scope`. A repository that was removed keeps its row. */
    scopeId: text("scope_id").notNull(),
    values: jsonb().notNull(),
    revision: integer().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.pluginId, table.scope, table.scopeId],
      name: "plugin_scoped_value_pk",
    }),
    check("plugin_scoped_value_scope", sql`scope IN ('member','repository')`),
    check("plugin_scoped_value_revision", sql`revision > 0`),
  ],
);

export const workspaceUserTeam = pgTable(
  "workspace_user_team",
  {
    workspaceId: text("workspace_id").notNull(),
    userId: text("user_id").notNull(),
    teamId: text("team_id").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.userId, table.teamId],
      name: "workspace_user_team_workspace_id_user_id_team_id_pk",
    }),
    foreignKey({
      columns: [table.workspaceId, table.userId],
      foreignColumns: [workspaceMember.workspaceId, workspaceMember.userId],
      name: "workspace_user_team_workspace_id_user_id_workspace_member_workspace_id_user_id_fk",
    }),
  ],
);

export const workspaceRepository = pgTable(
  "workspace_repository",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    repository: text().notNull(),
    teamId: text("team_id").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.repository, table.teamId],
      name: "workspace_repository_workspace_id_repository_team_id_pk",
    }),
  ],
);

export const workspaceSession = pgTable("workspace_session", {
  tokenHash: text("token_hash").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => workspaceUser.id),
  workspaceId: text("workspace_id")
    .notNull()
    .references(() => workspace.id),
  csrfToken: text("csrf_token").notNull(),
  authenticatedAt: bigint("authenticated_at", { mode: "number" }).notNull(),
  lastSeenAt: bigint("last_seen_at", { mode: "number" }).notNull(),
  expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
});

export const workspaceBootstrap = pgTable("workspace_bootstrap", {
  tokenHash: text("token_hash").primaryKey(),
  organizationId: text("organization_id"),
  expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
  consumedAt: bigint("consumed_at", { mode: "number" }),
});

/* Security: A one-time way in for one admin, made on the server with "paws admin-link". */
export const workspaceAdminLink = pgTable("workspace_admin_link", {
  tokenHash: text("token_hash").primaryKey(),
  workspaceId: text("workspace_id")
    .notNull()
    .references(() => workspace.id),
  userId: text("user_id")
    .notNull()
    .references(() => workspaceUser.id),
  expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
});

export const workspaceOauthRequest = pgTable("workspace_oauth_request", {
  stateHash: text("state_hash").primaryKey(),
  browserHash: text("browser_hash").notNull(),
  verifier: text().notNull(),
  bootstrapHash: text("bootstrap_hash"),
  expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
  assignmentHash: text("assignment_hash"),
  provider: text().default("linear").notNull(),
});

export const workspaceInvite = pgTable(
  "workspace_invite",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    githubLogin: text("github_login").notNull(),
    role: text().notNull(),
    invitedBy: text("invited_by")
      .notNull()
      .references(() => workspaceUser.id),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    acceptedAt: bigint("accepted_at", { mode: "number" }),
    acceptedUserId: text("accepted_user_id").references(() => workspaceUser.id),
    revokedAt: bigint("revoked_at", { mode: "number" }),
  },
  (table) => [
    uniqueIndex("workspace_invite_open_login")
      .on(table.workspaceId, table.githubLogin)
      .where(sql`accepted_at IS NULL AND revoked_at IS NULL`),
    check("workspace_invite_role", sql`role IN ('admin','member')`),
    check("workspace_invite_login", sql`github_login = lower(github_login) AND github_login <> ''`),
  ],
);

export const workspaceAccessAudit = pgTable("workspace_access_audit", {
  id: bigint({ mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
  workspaceId: text("workspace_id").references(() => workspace.id),
  userId: text("user_id").references(() => workspaceUser.id),
  action: text().notNull(),
  subject: text().notNull(),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
});

export const workspaceAssignment = pgTable(
  "workspace_assignment",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => linearSession.sessionId),
    generation: bigint({ mode: "number" }).notNull(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    actorId: text("actor_id").notNull(),
    tokenHash: text("token_hash").notNull(),
    fingerprint: text().notNull(),
    event: jsonb().notNull(),
    expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
    status: text().notNull(),
    linkId: text("link_id"),
    linkExpiresAt: bigint("link_expires_at", { mode: "number" }),
    completedAt: bigint("completed_at", { mode: "number" }),
  },
  (table) => [
    primaryKey({
      columns: [table.sessionId, table.generation],
      name: "workspace_assignment_session_id_generation_pk",
    }),
    unique().on(table.tokenHash),
    uniqueIndex("workspace_assignment_link_id").on(table.linkId),
    check(
      "workspace_assignment_check_2",
      sql`status IN ('pending','ready','accepted','continued','invalid')`,
    ),
  ],
);

export const workspaceGithubConnection = pgTable("workspace_github_connection", {
  workspaceId: text("workspace_id")
    .primaryKey()
    .references(() => workspace.id),
  generation: bigint({ mode: "number" }).default(0).notNull(),
  secretId: text("secret_id"),
  actorId: text("actor_id").references(() => workspaceUser.id),
  installationId: text("installation_id"),
  repositories: text().default("[]").notNull(),
});

export const workspaceGithubOauth = pgTable(
  "workspace_github_oauth",
  {
    stateHash: text("state_hash").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    userId: text("user_id")
      .notNull()
      .references(() => workspaceUser.id),
    sessionHash: text("session_hash").notNull(),
    secretId: text("secret_id").notNull(),
    expectedGeneration: bigint("expected_generation", { mode: "number" }).notNull(),
    intent: text().notNull(),
    expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
    status: text().default("pending").notNull(),
  },
  () => [
    check(
      "workspace_github_oauth_check_1",
      sql`status IN ('pending','claimed','complete','failed')`,
    ),
  ],
);

export const verifiedGithubAttribution = pgTable(
  "verified_github_attribution",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    userId: text("user_id")
      .notNull()
      .references(() => workspaceUser.id),
    githubId: bigint("github_id", { mode: "number" }),
    login: text(),
    name: text(),
    consentedAt: bigint("consented_at", { mode: "number" }),
    revokedAt: bigint("revoked_at", { mode: "number" }),
    revision: bigint({ mode: "number" }).default(0).notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.userId],
      name: "verified_github_attribution_workspace_id_user_id_pk",
    }),
    uniqueIndex("verified_github_attribution_account")
      .on(table.workspaceId, table.githubId)
      .where(sql`consented_at IS NOT NULL AND revoked_at IS NULL`),
    check("verified_github_attribution_check_1", sql`github_id>0`),
  ],
);

export const githubAttributionRequest = pgTable(
  "github_attribution_request",
  {
    stateHash: text("state_hash").primaryKey(),
    browserHash: text("browser_hash").notNull(),
    sessionHash: text("session_hash")
      .notNull()
      .references(() => workspaceSession.tokenHash, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    userId: text("user_id")
      .notNull()
      .references(() => workspaceUser.id),
    revision: bigint({ mode: "number" }).notNull(),
    expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
    returnPath: text("return_path"),
  },
  () => [
    check(
      "github_attribution_request_check_1",
      sql`return_path IS NULL OR return_path = '/status/settings/account' OR ( length(return_path) = 35 AND substr(return_path, 1, 9) = '/onboard/' AND substr(return_path, 10) !~ '[^0-9A-Za-z]' )`,
    ),
  ],
);
