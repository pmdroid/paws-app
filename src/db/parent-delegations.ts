import { and, asc, eq, inArray, isNull, ne, notInArray, sql } from "drizzle-orm";
import type { TaskMode, WorkItemState } from "../core";
import { type Q, type Steps } from "./db";
import type { ManagedBlockerItem } from "./item-dependencies";

export type ParentDelegationRow<Edge> = {
  delegationId: string;
  workspaceId: string;
  organizationId: string;
  sessionId: string;
  ownerUserId: string;
  edges: Edge[];
  stoppedAt: number | null;
};

function subColumns(q: Q) {
  const { parentDelegationIssue: c } = q.t;
  return {
    parentDelegationId: c.parentDelegationId,
    issueId: c.issueId,
    identifier: c.identifier,
    title: c.title,
    url: c.url,
    sessionId: c.sessionId,
    delegationId: c.delegationId,
  };
}

export function* readParentDelegationSteps<Edge>(
  q: Q,
  delegationId: string,
): Steps<ParentDelegationRow<Edge> | null> {
  const { parentDelegation: p } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        delegationId: p.delegationId,
        workspaceId: p.workspaceId,
        organizationId: p.organizationId,
        sessionId: p.sessionId,
        ownerUserId: p.ownerUserId,
        edges: p.edges,
        stoppedAt: p.stoppedAt,
      })
      .from(p)
      .where(eq(p.delegationId, delegationId)),
  );
  return row ? { ...row, edges: row.edges as Edge[] } : null;
}

export function* listParentSubIssuesSteps(q: Q, parentDelegationId: string) {
  const { parentDelegationIssue: c } = q.t;
  return yield* q.all(
    q.orm
      .select(subColumns(q))
      .from(c)
      .where(and(eq(c.parentDelegationId, parentDelegationId), isNull(c.releasedAt)))
      .orderBy(asc(c.position), asc(c.issueId)),
  );
}

export function* listParentSubIssuesWithReleasedSteps(q: Q, parentDelegationId: string) {
  const { parentDelegationIssue: c } = q.t;
  return yield* q.all(
    q.orm
      .select({ ...subColumns(q), releasedAt: c.releasedAt })
      .from(c)
      .where(eq(c.parentDelegationId, parentDelegationId))
      .orderBy(asc(c.position), asc(c.issueId)),
  );
}

export function* releaseParentSubIssueSteps(
  q: Q,
  parentDelegationId: string,
  issueId: string,
  now: number,
) {
  const { parentDelegationIssue: c } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(c)
      .set({ releasedAt: now })
      .where(
        and(
          eq(c.parentDelegationId, parentDelegationId),
          eq(c.issueId, issueId),
          isNull(c.sessionId),
          isNull(c.releasedAt),
        ),
      )
      .returning({ issueId: c.issueId }),
  );
  return rows.length;
}

export function* parentSubIssueForSessionSteps(q: Q, sessionId: string) {
  const { parentDelegationIssue: c } = q.t;
  return (
    (yield* q.one(
      q.orm
        .select(subColumns(q))
        .from(c)
        .where(and(eq(c.sessionId, sessionId), isNull(c.releasedAt))),
    )) ?? null
  );
}

export function* anyParentSubIssueForSessionSteps(q: Q, sessionId: string) {
  const { parentDelegationIssue: c } = q.t;
  return (
    (yield* q.one(q.orm.select(subColumns(q)).from(c).where(eq(c.sessionId, sessionId)))) ?? null
  );
}

export function* activeParentSubIssueSteps(q: Q, issueId: string, organizationId: string) {
  const { parentDelegationIssue: c, workspace: w } = q.t;
  return (
    (yield* q.one(
      q.orm
        .select(subColumns(q))
        .from(c)
        .innerJoin(w, eq(w.id, c.workspaceId))
        .where(
          and(
            eq(c.issueId, issueId),
            isNull(c.releasedAt),
            eq(w.linearOrganizationId, organizationId),
          ),
        ),
    )) ?? null
  );
}

export function* parentSubIssueActiveSteps(q: Q, workspaceId: string, issueId: string) {
  const { parentDelegationIssue: c } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(c)
      .where(and(eq(c.workspaceId, workspaceId), eq(c.issueId, issueId), isNull(c.releasedAt))),
  );
  return row !== undefined;
}

export function* parentSubIssueIdentifierSteps(
  q: Q,
  parentDelegationId: string,
  issueId: string,
): Steps<string | undefined> {
  const { parentDelegationIssue: c } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ identifier: c.identifier })
      .from(c)
      .where(and(eq(c.parentDelegationId, parentDelegationId), eq(c.issueId, issueId))),
  );
  return row?.identifier;
}

export function* parentDelegationActiveSteps(q: Q, workspaceId: string, parentIssueId: string) {
  const { parentDelegation: p } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(p)
      .where(
        and(
          eq(p.workspaceId, workspaceId),
          eq(p.parentIssueId, parentIssueId),
          isNull(p.stoppedAt),
        ),
      ),
  );
  return row !== undefined;
}

export function* listActiveParentDelegationIdsSteps(q: Q) {
  const { parentDelegation: p } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: p.delegationId })
      .from(p)
      .where(isNull(p.stoppedAt))
      .orderBy(asc(p.createdAt)),
  );
  return rows.map((row) => row.id);
}

type NewParentDelegation<Edge> = {
  delegationId: string;
  workspaceId: string;
  organizationId: string;
  parentIssueId: string;
  parentIdentifier: string;
  title: string;
  sessionId: string;
  ownerUserId: string;
  edges: readonly Edge[];
  createdAt: number;
};

export function* insertParentDelegationSteps<Edge>(q: Q, parent: NewParentDelegation<Edge>) {
  yield* q.exec(
    q.orm.insert(q.t.parentDelegation).values({ ...parent, edges: parent.edges as Edge[] }),
  );
}

type NewParentSubIssue = {
  parentDelegationId: string;
  workspaceId: string;
  issueId: string;
  identifier: string;
  title: string;
  url: string | null;
  position: number;
};

export function* insertParentSubIssueSteps(q: Q, sub: NewParentSubIssue) {
  yield* q.exec(q.orm.insert(q.t.parentDelegationIssue).values(sub));
}

export function* claimParentSubIssueSessionSteps(
  q: Q,
  parentDelegationId: string,
  issueId: string,
  sessionId: string,
) {
  const { parentDelegationIssue: c } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(c)
      .set({ sessionId })
      .where(
        and(
          eq(c.parentDelegationId, parentDelegationId),
          eq(c.issueId, issueId),
          isNull(c.sessionId),
          isNull(c.releasedAt),
        ),
      )
      .returning({ issueId: c.issueId }),
  );
  return rows.length;
}

export function* moveParentSubIssueSessionSteps(
  q: Q,
  move: { parentDelegationId: string; issueId: string; from: string; to: string },
) {
  const { parentDelegationIssue: c } = q.t;
  yield* q.exec(
    q.orm
      .update(c)
      .set({ sessionId: move.to, delegationId: null })
      .where(
        and(
          eq(c.parentDelegationId, move.parentDelegationId),
          eq(c.issueId, move.issueId),
          eq(c.sessionId, move.from),
        ),
      ),
  );
}

export function* setParentSubIssueDelegationSteps(q: Q, sessionId: string, delegationId: string) {
  const { parentDelegationIssue: c } = q.t;
  yield* q.exec(q.orm.update(c).set({ delegationId }).where(eq(c.sessionId, sessionId)));
}

export function* setParentDelegationErrorSteps(
  q: Q,
  delegationId: string,
  lastError: string | null,
) {
  const { parentDelegation: p } = q.t;
  yield* q.exec(q.orm.update(p).set({ lastError }).where(eq(p.delegationId, delegationId)));
}

export function* listIssueBlockerItemsSteps(q: Q, workspaceId: string, issueId: string) {
  const { linearSession, remoteMergeFact, workItem, workItemTask, workspace } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        state: workItem.state,
        mode: workItemTask.mode,
        cancelRequested: workItem.cancelRequested,
        mergeSha: remoteMergeFact.mergeSha,
        delivery: workItem.delivery,
        deliveredHead: workItem.deliveredHead,
      })
      .from(workItem)
      .innerJoin(linearSession, eq(linearSession.sessionId, workItem.sessionKey))
      .innerJoin(workspace, eq(workspace.linearOrganizationId, linearSession.organizationId))
      .leftJoin(workItemTask, eq(workItemTask.itemId, workItem.id))
      .leftJoin(remoteMergeFact, eq(remoteMergeFact.itemId, workItem.id))
      .where(
        and(
          eq(workspace.id, workspaceId),
          eq(workItem.linearIssueId, issueId),
          ne(workItem.state, "cancelled"),
          sql`NOT EXISTS(SELECT 1 FROM work_item_specification p WHERE p.item_id=${workItem.id} AND p.present=0)`,
        ),
      )
      .orderBy(asc(workItem.createdAt), asc(workItem.id)),
  );
  return rows.map((row): ManagedBlockerItem => ({
    ...row,
    state: row.state as WorkItemState,
    mode: row.mode as TaskMode | null,
  }));
}

export function* workspaceIssueHasOpenItemSteps(q: Q, workspaceId: string, issueId: string) {
  const { linearSession, workItem, workspace } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(workItem)
      .innerJoin(linearSession, eq(linearSession.sessionId, workItem.sessionKey))
      .innerJoin(workspace, eq(workspace.linearOrganizationId, linearSession.organizationId))
      .where(
        and(
          eq(workspace.id, workspaceId),
          eq(workItem.linearIssueId, issueId),
          notInArray(workItem.state, ["completed", "merged", "cancelled"]),
        ),
      )
      .limit(1),
  );
  return row !== undefined;
}

export function* delegationHasLiveItemSteps(q: Q, delegationId: string) {
  const { workItem } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(workItem)
      .where(
        and(
          eq(workItem.delegationId, delegationId),
          notInArray(workItem.state, ["failed", "cancelled"]),
        ),
      ),
  );
  return row !== undefined;
}

export function* listFailedDelegationItemIdsSteps(q: Q, delegationId: string) {
  const { workItem } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: workItem.id })
      .from(workItem)
      .where(and(eq(workItem.delegationId, delegationId), inArray(workItem.state, ["failed"]))),
  );
  return rows.map((row) => row.id);
}

export function* setItemOwnerSteps(q: Q, itemId: string, ownerUserId: string) {
  const { workItem } = q.t;
  yield* q.exec(q.orm.update(workItem).set({ ownerUserId }).where(eq(workItem.id, itemId)));
}
