import {
  MCP_SCOPES,
  RUNTIME_READ_SCOPE,
  WORK_WRITE_SCOPE,
  type RuntimeReadScope,
} from "./contract";

/**
 * One consented MCP connection: a member let one client read their runtime view. A grant
 * never adds access: every request intersects it with the member's access as it is now.
 */
export interface McpGrant {
  id: string;
  workspaceId: string;
  userId: string;
  clientId: string;
  scopes: readonly string[];
  /** `owner/name`, lower case. Null: every repository the member can see. */
  repositories: readonly string[] | null;
  sessions: readonly string[] | null;
  /** Repositories where the member approved this client's starts in advance. */
  startRepositories?: readonly string[];
  expiresAt: string;
  revokedAt: string | null;
}

/** The member behind a grant, read fresh for each request. */
export interface McpMember {
  workspaceId: string;
  userId: string;
  /** False when the member left, was removed or revoked. */
  usable: boolean;
  /** Repositories the member can see now, lower case `owner/name`. */
  repositories: readonly string[];
}

export const RUNTIME_DENIALS = [
  "unknown_grant",
  "expired",
  "revoked",
  "member_inactive",
  "workspace_mismatch",
  "insufficient_scope",
] as const;
export type RuntimeDenial = (typeof RUNTIME_DENIALS)[number];

export type RuntimeAuthorization =
  | { ok: true; scope: RuntimeReadScope }
  | { ok: false; reason: RuntimeDenial };

/**
 * Decide one request. Pure, so the HTTP layer calls it on every request and every tool call
 * with the grant and member it just read; nothing here is cached. An admin's role gives no
 * wider read: the scope is the member's own repositories narrowed by the grant.
 */
export function authorizeRuntimeRead(
  grant: McpGrant | null,
  member: McpMember | null,
  options: { now: Date; requiredScope?: string },
): RuntimeAuthorization {
  if (grant === null) return { ok: false, reason: "unknown_grant" };
  if (grant.revokedAt !== null) return { ok: false, reason: "revoked" };
  const expires = Date.parse(grant.expiresAt);
  if (!Number.isFinite(expires) || expires <= options.now.getTime()) {
    return { ok: false, reason: "expired" };
  }
  if (member === null || !member.usable) return { ok: false, reason: "member_inactive" };
  if (member.workspaceId !== grant.workspaceId || member.userId !== grant.userId) {
    return { ok: false, reason: "workspace_mismatch" };
  }
  if (!grant.scopes.includes(options.requiredScope ?? RUNTIME_READ_SCOPE)) {
    return { ok: false, reason: "insufficient_scope" };
  }
  const current = new Set(member.repositories.map((name) => name.toLowerCase()));
  const repositories =
    grant.repositories === null
      ? [...current]
      : grant.repositories.map((name) => name.toLowerCase()).filter((name) => current.has(name));
  return {
    ok: true,
    scope: {
      workspaceId: grant.workspaceId,
      userId: grant.userId,
      grantId: grant.id,
      clientId: grant.clientId,
      repositories: [...new Set(repositories)].sort(),
      sessions: grant.sessions === null ? null : [...grant.sessions],
      write: grant.scopes.includes(WORK_WRITE_SCOPE),
      scopes: (MCP_SCOPES as readonly string[]).filter((name) => grant.scopes.includes(name)),
      grantRepositories:
        grant.repositories === null
          ? null
          : [...new Set(grant.repositories.map((name) => name.toLowerCase()))].sort(),
      startRepositories: [
        ...new Set(
          (grant.startRepositories ?? [])
            .map((name) => name.toLowerCase())
            .filter((name) => repositories.includes(name)),
        ),
      ].sort(),
    },
  };
}
