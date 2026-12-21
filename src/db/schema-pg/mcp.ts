import {
  bigint,
  check,
  foreignKey,
  index,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { jsonb } from "./types";
import { workItem } from "./items";
import { workspace, workspaceUser } from "./workspace";

/** An MCP client known to a workspace: a Client ID Metadata Document URL or a registered id. */
export const mcpClient = pgTable(
  "mcp_client",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    clientId: text("client_id").notNull(),
    kind: text().notNull(),
    name: text().notNull(),
    redirectUris: jsonb("redirect_uris").notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    metadataFetchedAt: bigint("metadata_fetched_at", { mode: "number" }),
  },
  (table) => [
    primaryKey({
      columns: [table.workspaceId, table.clientId],
      name: "mcp_client_workspace_id_client_id_pk",
    }),
    check("mcp_client_kind", sql`kind IN ('cimd','registered')`),
  ],
);

/** One member's consent for one client. Revoking keeps the row so the member can see it. */
export const mcpGrant = pgTable(
  "mcp_grant",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    userId: text("user_id")
      .notNull()
      .references(() => workspaceUser.id),
    clientId: text("client_id").notNull(),
    label: text().notNull(),
    scopes: jsonb().notNull(),
    repositories: jsonb(),
    /** Repositories, lower case `owner/name`, where the member approved this client's starts in advance. */
    startRepositories: jsonb("start_repositories"),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
    revokedAt: bigint("revoked_at", { mode: "number" }),
    revokedReason: text("revoked_reason"),
    lastUsedAt: bigint("last_used_at", { mode: "number" }),
  },
  (table) => [
    foreignKey({
      columns: [table.workspaceId, table.clientId],
      foreignColumns: [mcpClient.workspaceId, mcpClient.clientId],
      name: "mcp_grant_client_fk",
    }).onDelete("cascade"),
    index("mcp_grant_member").on(table.workspaceId, table.userId),
  ],
);

/** A single-use authorization code. Only its SHA-256 hash is stored. */
export const mcpAuthCode = pgTable(
  "mcp_auth_code",
  {
    codeHash: text("code_hash").primaryKey(),
    grantId: text("grant_id")
      .notNull()
      .references(() => mcpGrant.id, { onDelete: "cascade" }),
    redirectUri: text("redirect_uri").notNull(),
    codeChallenge: text("code_challenge").notNull(),
    resource: text().notNull(),
    expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
    usedAt: bigint("used_at", { mode: "number" }),
  },
  (table) => [index("mcp_auth_code_grant").on(table.grantId)],
);

/** An access or refresh token. Only its SHA-256 hash is stored. */
export const mcpToken = pgTable(
  "mcp_token",
  {
    tokenHash: text("token_hash").primaryKey(),
    grantId: text("grant_id")
      .notNull()
      .references(() => mcpGrant.id, { onDelete: "cascade" }),
    kind: text().notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
    revokedAt: bigint("revoked_at", { mode: "number" }),
    rotatedAt: bigint("rotated_at", { mode: "number" }),
  },
  (table) => [
    check("mcp_token_kind", sql`kind IN ('access','refresh')`),
    check("mcp_token_rotated", sql`rotated_at IS NULL OR kind = 'refresh'`),
    index("mcp_token_grant").on(table.grantId),
  ],
);

/**
 * A start an MCP client asked for that waits for a person's approval. One row per work item; a
 * resolved row keeps how the wait ended, and a later request for the same item opens it again.
 */
export const mcpStartRequest = pgTable(
  "mcp_start_request",
  {
    itemId: text("item_id")
      .primaryKey()
      .references(() => workItem.id),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    grantId: text("grant_id")
      .notNull()
      .references(() => mcpGrant.id, { onDelete: "cascade" }),
    /** The member behind the connection, who owns the work once it starts. */
    userId: text("user_id")
      .notNull()
      .references(() => workspaceUser.id),
    idempotencyKey: text("idempotency_key").notNull(),
    /** The request version the client asked to start. */
    version: bigint({ mode: "number" }).notNull(),
    requestedAt: bigint("requested_at", { mode: "number" }).notNull(),
    resolvedAt: bigint("resolved_at", { mode: "number" }),
    resolution: text(),
    resolvedBy: text("resolved_by").references(() => workspaceUser.id),
  },
  (table) => [
    check(
      "mcp_start_request_resolution",
      sql`resolution IS NULL OR resolution IN ('approved','refused','dismissed','revoked','changed','started')`,
    ),
    check("mcp_start_request_resolved", sql`(resolved_at IS NULL) = (resolution IS NULL)`),
    index("mcp_start_request_member").on(table.workspaceId, table.userId),
    index("mcp_start_request_grant").on(table.grantId),
  ],
);

export const mcpFileWrite = pgTable(
  "mcp_file_write",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspace.id),
    grantId: text("grant_id")
      .notNull()
      .references(() => mcpGrant.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => workspaceUser.id),
    itemId: text("item_id")
      .notNull()
      .references(() => workItem.id, { onDelete: "cascade" }),
    idempotencyKey: text("idempotency_key").notNull(),
    action: text().notNull(),
    status: text().notNull(),
    fileId: text("file_id"),
    filename: text(),
    mediaType: text("media_type"),
    sizeBytes: bigint("size_bytes", { mode: "number" }),
    contentBase64: text("content_base64"),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    resolvedAt: bigint("resolved_at", { mode: "number" }),
    resolvedBy: text("resolved_by").references(() => workspaceUser.id),
  },
  (table) => [
    uniqueIndex("mcp_file_write_key").on(table.grantId, table.idempotencyKey),
    index("mcp_file_write_item").on(table.itemId, table.status),
    check("mcp_file_write_action", sql`action IN ('add','delete')`),
    check("mcp_file_write_status", sql`status IN ('requested','applied','refused')`),
  ],
);
