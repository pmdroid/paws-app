
import { and, asc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { type WorkItemState } from "../core";
import { type Q, type Steps } from "./db";

export type IntakeItemRow = {
  id: string;
  delegationId: string;
  linearIssueId: string;
  linearIdentifier: string;
  title: string;
  state: WorkItemState;
  branchName: string;
  position: number;
  version: number;
};

export function* listDelegationItemsSteps(q: Q, delegationId: string): Steps<IntakeItemRow[]> {
  const { workItem } = q.t;
  return (yield* q.all(
    q.orm
      .select({
        id: workItem.id,
        delegationId: workItem.delegationId,
        linearIssueId: workItem.linearIssueId,
        linearIdentifier: workItem.linearIdentifier,
        title: workItem.title,
        state: sql<WorkItemState>`${workItem.state}`,
        branchName: workItem.branchName,
        position: workItem.position,
        version: workItem.version,
      })
      .from(workItem)
      .where(
        and(
          eq(workItem.delegationId, delegationId),
          isNotNull(workItem.linearIssueId),
          isNotNull(workItem.linearIdentifier),
        ),
      )
      .orderBy(asc(workItem.position), asc(workItem.linearIdentifier)),
  )) as IntakeItemRow[];
}

export function* insertItemContinuationSteps(
  q: Q,
  itemId: string,
  previousItemId: string,
  branch: string,
): Steps<void> {
  yield* q.exec(q.orm.insert(q.t.itemContinuation).values({ itemId, previousItemId, branch }));
}

type ItemDelegation = { delegationId: string; issueId: string | null; cancelRequested: number };

export function* readItemDelegationSteps(q: Q, itemId: string): Steps<ItemDelegation | null> {
  const { workItem } = q.t;
  return (
    (yield* q.one(
      q.orm
        .select({
          delegationId: workItem.delegationId,
          issueId: workItem.linearIssueId,
          cancelRequested: workItem.cancelRequested,
        })
        .from(workItem)
        .where(eq(workItem.id, itemId)),
    )) ?? null
  );
}

export function* delegationWorkspaceIdSteps(q: Q, delegationId: string): Steps<string | undefined> {
  const { linearSession, workItem, workspace } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: workspace.id })
      .from(workspace)
      .innerJoin(linearSession, eq(linearSession.organizationId, workspace.linearOrganizationId))
      .innerJoin(workItem, eq(workItem.sessionKey, linearSession.sessionId))
      .where(eq(workItem.delegationId, delegationId))
      .limit(1),
  );
  if (row) return row.id;
  const { workStart } = q.t;
  const started = yield* q.one(
    q.orm
      .select({ id: workStart.workspaceId })
      .from(workStart)
      .innerJoin(workItem, eq(workItem.id, workStart.itemId))
      .where(and(eq(workItem.delegationId, delegationId), isNull(workItem.sessionKey)))
      .limit(1),
  );
  return started?.id;
}

export type PublicationIdentity = {
  delegationId: string;
  workspaceId: string;
  checkpoint: string | null;
  runId: string;
  agent: string;
  runKind: string;
  runStatus: string;
  specificationHash: string;
  specificationRevision: number;
  sessionId: string;
  sessionGeneration: number;
  organizationId: string;
  teamId: string;
  clientId: string;
  appUserId: string;
  creatorId: string | null;
  actorId: string | null;
};
