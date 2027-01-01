import {
  mcpGrantSteps,
  memberRepositoriesSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  type Db,
  type McpGrantRow,
} from "../db";
import {
  authorizeRuntimeRead,
  type McpGrant,
  type RuntimeAuthorization,
} from "../outside-requests";

export function grantFacts(row: McpGrantRow): McpGrant {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    userId: row.userId,
    clientId: row.clientId,
    scopes: row.scopes,
    repositories: row.repositories,
    sessions: null,
    startRepositories: row.startRepositories,
    expiresAt: new Date(row.expiresAt).toISOString(),
    revokedAt: row.revokedAt === null ? null : new Date(row.revokedAt).toISOString(),
  };
}

export async function authorizeMcpGrant(
  store: Db,
  grantId: string,
  at: number,
  /* Security: Where the token was sent. A connection made for one plugin says nothing at another one's address. */
  address?: string,
): Promise<RuntimeAuthorization> {
  const facts = await store.run(function* (q) {
    const grant = yield* mcpGrantSteps(q, grantId);
    if (grant === null || (address !== undefined && grant.address !== address)) return null;
    const member = yield* workspaceMemberSteps(q, grant.workspaceId, grant.userId);
    const usable = workspaceMemberUsable(member);
    const repositories = usable
      ? yield* memberRepositoriesSteps(q, grant.workspaceId, grant.userId)
      : [];
    return {
      grant,
      member: member === null ? null : { workspaceId: grant.workspaceId, userId: grant.userId },
      usable,
      repositories,
    };
  });
  return authorizeRuntimeRead(
    facts === null ? null : grantFacts(facts.grant),
    facts?.member == null
      ? null
      : { ...facts.member, usable: facts.usable, repositories: facts.repositories },
    { now: new Date(at) },
  );
}

export function mcpConnectionLive(store: Db, now: () => number = Date.now) {
  return async (grantId: string): Promise<boolean> =>
    (await authorizeMcpGrant(store, grantId, now())).ok;
}
