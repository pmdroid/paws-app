import {
  mcpGrantSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  type Db,
  type McpGrantRow,
} from "../db";
import { memberRepositoriesSteps } from "../improvements";
import { authorizeRuntimeRead, type McpGrant, type RuntimeAuthorization } from "../mcp";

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
): Promise<RuntimeAuthorization> {
  const facts = await store.run(function* (q) {
    const grant = yield* mcpGrantSteps(q, grantId);
    if (grant === null) return null;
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
