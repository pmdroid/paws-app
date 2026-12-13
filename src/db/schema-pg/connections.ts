import { bigint, check, foreignKey, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { workspace, workspaceMember } from "./workspace";

export const connection = pgTable(
  "connection",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    provider: text().notNull(),
    identityKind: text("identity_kind").notNull(),
    memberId: text("member_id"),
    externalInstallationId: text("external_installation_id"),
    endpoint: text().notNull(),
    secretSource: text("secret_source").notNull(),
    state: text().notNull(),
    health: text().notNull().default("unknown"),
    failureReason: text("failure_reason"),
    expiresAt: bigint("expires_at", { mode: "number" }),
    revision: bigint({ mode: "number" }).notNull().default(1),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [
    foreignKey({
      name: "connection_member_fk",
      columns: [table.workspaceId, table.memberId],
      foreignColumns: [workspaceMember.workspaceId, workspaceMember.userId],
    }),
    check(
      "connection_identity_kind",
      sql`identity_kind IN ('provider_key','app_installation','personal_grant','workload_identity')`,
    ),
    check(
      "connection_member_owner",
      sql`(identity_kind = 'personal_grant') = (member_id IS NOT NULL)`,
    ),
    check(
      "connection_secret_source",
      sql`secret_source IN ('sealed','linear','slack','github','aws')`,
    ),
    check(
      "connection_reference_shared",
      sql`secret_source = 'sealed' OR identity_kind = 'app_installation' OR identity_kind = 'workload_identity'`,
    ),
    check(
      "connection_workload_identity",
      sql`(identity_kind = 'workload_identity') = (secret_source = 'aws')`,
    ),
    check("connection_state", sql`state IN ('active','needs_secret','disconnected','revoked')`),
    check("connection_health", sql`health IN ('unknown','ok','failing')`),
    check(
      "connection_failure_reason",
      sql`failure_reason IN ('unauthorized','unreachable','rate_limited','expired','refresh_failed','origin_changed','revoked')`,
    ),
    uniqueIndex("connection_live_identity")
      .on(
        table.workspaceId,
        table.provider,
        table.identityKind,
        sql`coalesce(${table.memberId}, '')`,
        sql`coalesce(${table.externalInstallationId}, '')`,
      )
      .where(sql`state IN ('active','needs_secret')`),
  ],
);

export const connectionSecret = pgTable("connection_secret", {
  connectionId: text("connection_id")
    .primaryKey()
    .references(() => connection.id, { onDelete: "cascade" }),
  origin: text().notNull(),
  ciphertext: text().notNull(),
  revision: bigint({ mode: "number" }).notNull(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
});
