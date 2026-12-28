import { and, eq, isNotNull } from "drizzle-orm";
import { holderSignInsSteps } from "./agent-accounts";
import type { Q, Steps } from "./db";
import { workAccountPolicySteps } from "./work-account-policy";

function* githubSetupSteps(q: Q, workspaceId?: string): Steps<boolean> {
  const c = q.t.workspaceGithubConnection;
  const connections = yield* q.all(
    q.orm
      .select({ repositories: c.repositories })
      .from(c)
      .where(
        and(
          isNotNull(c.secretId),
          isNotNull(c.installationId),
          workspaceId === undefined ? undefined : eq(c.workspaceId, workspaceId),
        ),
      ),
  );
  return connections.some((row) => listsRepository(row.repositories));
}

function* delegatedSetupSteps(q: Q, userId?: string): Steps<boolean> {
  const w = q.t.workItem;
  const item = yield* q.one(
    q.orm
      .select({ id: w.id })
      .from(w)
      .where(userId === undefined ? undefined : eq(w.ownerUserId, userId))
      .limit(1),
  );
  return item !== undefined;
}

/* Why: Plugins belong to the whole installation, so a run in any workspace counts. */
export function* hasRunWorkSteps(q: Q): Steps<boolean> {
  return (yield* q.one(q.orm.select({ id: q.t.run.id }).from(q.t.run).limit(1))) !== undefined;
}

function* payerSignedInSteps(q: Q, workspaceId: string, requesterId: string) {
  const { payer } = yield* workAccountPolicySteps(q, { workspaceId, requesterId });
  return (yield* holderSignInsSteps(q, payer)).length > 0;
}

export function* viewerSetupFactsSteps(q: Q, workspaceId: string, userId: string, admin: boolean) {
  const signedIn = yield* payerSignedInSteps(q, workspaceId, userId);
  const workspace = yield* q.one(
    q.orm
      .select({ organization: q.t.workspace.linearOrganizationId, name: q.t.workspace.name })
      .from(q.t.workspace)
      .where(eq(q.t.workspace.id, workspaceId)),
  );
  return {
    linear: (workspace?.organization ?? null) !== null,
    ...(workspace ? { workspace: workspace.name } : {}),
    github: yield* githubSetupSteps(q, workspaceId),
    agent: signedIn,
    delegated: yield* delegatedSetupSteps(q, admin ? undefined : userId),
  };
}

function listsRepository(repositories: string): boolean {
  try {
    const names: unknown = JSON.parse(repositories);
    return Array.isArray(names) && names.some((name) => typeof name === "string");
  } catch {
    return false;
  }
}
