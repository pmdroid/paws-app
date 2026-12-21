import { bigint, check, foreignKey, index, pgTable, primaryKey, text } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { jsonb } from "./types";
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
