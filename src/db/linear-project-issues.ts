import { and, desc, eq, isNotNull } from "drizzle-orm";
import { LINEAR_PROVIDER } from "../core";
import type { Q, Steps } from "./db";

type LinearIssueScope = { organizationId: string; id: string };

// Security: Work the Linear plugin started has no Linear session. Its workspace must be the one of the Linear organization that asks.
export const pluginIssueWhere = (q: Q, scope: LinearIssueScope) =>
  and(
    eq(q.t.workItem.issueProvider, LINEAR_PROVIDER),
    eq(q.t.workItem.issueExternalId, scope.id),
    isNotNull(q.t.workItem.issueInstance),
    eq(q.t.workspace.linearOrganizationId, scope.organizationId),
  );

export function* pluginIssueItemSteps(
  q: Q,
  scope: LinearIssueScope & { workspaceId: string },
): Steps<{ id: string; createdAt: number } | null> {
  const { workItem, workspace, workStart } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: workItem.id, createdAt: workItem.createdAt })
      .from(workItem)
      .innerJoin(workStart, eq(workStart.itemId, workItem.id))
      .innerJoin(workspace, eq(workspace.id, workStart.workspaceId))
      .where(and(eq(workspace.id, scope.workspaceId), pluginIssueWhere(q, scope)))
      .orderBy(desc(workItem.createdAt), desc(workItem.id))
      .limit(1),
  );
  return row ?? null;
}
