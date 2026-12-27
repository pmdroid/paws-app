import { itemKeySql } from "./item-key";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  ne,
  not,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  COMPLETE_WITHOUT_CHANGE,
  NOTHING_TO_PUBLISH_REASON,
  LINEAR_PROVIDER,
  delegationHasOpenWork,
  parentIssueIdSql,
  type Delivery,
  type TaskMode,
  type WorkItemState,
  repositoryIdOf,
} from "../core";
import { type Q, type Steps, type Db } from "./db";
import { jsonText } from "./json-text";
import { ITEM_DEPENDENCY, listItemBlockerNodesSteps, type DependencyNode } from "./task-blocks";

export type DependencyItem = {
  id: string;
  delegationId: string;
  linearIssueId: string;
  identifier: string;
  title: string;
  state: WorkItemState;
  cancelRequested: number;
  mode: TaskMode | null;
  delivery: Delivery;
  deliveredHead: string | null;
  brief: string | null;
};

export type DependencyIdentity = {
  delegationIssueId: string;
  sessionId: string;
  organizationId: string;
  clientId: string;
  appUserId: string;
  sessionGeneration: number;
  teamId: string;
  ownerActorId: string | null;
  creatorId: string | null;
};

export type DependencySnapshot = {
  generation: number;
  scope: string;
  blockerStates: string;
  blockerKeys: string;
  externalEvidence: string;
  workspaceId: string;
};

export type ManagedBlockerItem = {
  state: WorkItemState;
  mode: TaskMode | null;
  cancelRequested: number;
  mergeSha: string | null;
  delivery: Delivery;
  deliveredHead: string | null;
  repository?: string | null;
};

export function* itemSpecificationPresentSteps(q: Q, itemId: string) {
  const { workItem, workItemSpecification } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ present: sql<number>`COALESCE(${workItemSpecification.present},1)` })
      .from(workItem)
      .leftJoin(workItemSpecification, eq(workItemSpecification.itemId, workItem.id))
      .where(eq(workItem.id, itemId)),
  );
  return row?.present ?? null;
}

export function* itemSpecificationRevisionSteps(q: Q, itemId: string) {
  const { workItemSpecification } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ revision: workItemSpecification.revision })
      .from(workItemSpecification)
      .where(eq(workItemSpecification.itemId, itemId)),
  );
  return row?.revision ?? null;
}

export function* readDependencyScopeSteps(
  q: Q,
  itemId: string,
  workspaceId: string,
): Steps<(DependencyItem & DependencyIdentity) | null> {
  const found = (yield* listDependencyScopesSteps(q, [itemId])).get(itemId);
  return found?.workspaceId === workspaceId ? found.scope : null;
}

export function* listDependencyScopesSteps(q: Q, itemIds: readonly string[]) {
  const rows = yield* q.all(
    q.orm
      .select({
        workspaceId: sql<string>`w.id`,
        id: sql<string>`i.id`,
        delegationId: sql<string>`i.delegation_id`,
        linearIssueId: sql<string>`i.linear_issue_id`,
        identifier: sql<string | null>`i.linear_identifier`,
        title: sql<string>`i.title`,
        state: sql<WorkItemState>`i.state`,
        cancelRequested: sql<number>`i.cancel_requested`.mapWith(Number),
        mode: sql<TaskMode | null>`t.mode`,
        delivery: sql<Delivery>`i.delivery`,
        deliveredHead: sql<string | null>`i.delivered_head`,
        brief: sql<unknown>`i.brief`,
        delegationIssueId: sql<string>`${sql.raw(parentIssueIdSql("i"))}`,
        sessionId: sql<string>`s.session_id`,
        organizationId: sql<string>`s.organization_id`,
        clientId: sql<string>`s.oauth_client_id`,
        appUserId: sql<string>`s.app_user_id`,
        sessionGeneration: sql<number>`s.generation`.mapWith(Number),
        teamId: sql<string>`s.team_id`,
        ownerActorId: sql<string | null>`COALESCE((SELECT u.linear_user_id FROM workspace_user u
         JOIN work_item oi ON oi.owner_user_id=u.id
         WHERE oi.delegation_id=i.delegation_id AND oi.session_key=s.session_id
         ORDER BY oi.created_at, oi.position, oi.id LIMIT 1),
       (SELECT oi.delegated_by FROM work_item oi
         WHERE oi.delegation_id=i.delegation_id AND oi.session_key=s.session_id AND oi.delegated_by IS NOT NULL
         ORDER BY oi.created_at, oi.position, oi.id LIMIT 1), s.creator_id)`,
        creatorId: sql<string | null>`s.creator_id`,
      })
      .from(sql`work_item i`)
      .innerJoin(
        sql`linear_session s`,
        sql`s.session_id=(
         SELECT si.session_key FROM work_item si
         JOIN linear_session ls ON ls.session_id=si.session_key AND ls.stopped_at IS NULL
         WHERE si.delegation_id=i.delegation_id
         ORDER BY si.created_at, si.position, si.id LIMIT 1)`,
      )
      .innerJoin(sql`workspace w`, sql`w.linear_organization_id=s.organization_id`)
      .leftJoin(sql`work_item_task t`, sql`t.item_id=i.id`)
      .leftJoin(sql`work_item_specification p`, sql`p.item_id=i.id`)
      .where(
        sql`${inArray(sql`i.id`, [...itemIds])} AND ${sql.raw(delegationHasOpenWork("i.delegation_id"))}
       AND s.stopped_at IS NULL
       AND s.oauth_client_id IS NOT NULL AND s.app_user_id IS NOT NULL
       AND s.team_id IS NOT NULL AND COALESCE(p.present,1)=1`,
      ),
  );
  return new Map(
    rows.map(({ workspaceId, ...row }) => {
      const scope = { ...row, brief: row.brief === null ? null : JSON.stringify(row.brief) };
      return [row.id, { workspaceId, scope: scope as DependencyItem & DependencyIdentity }];
    }),
  );
}

export function* listPresentDelegationItemsSteps(q: Q, delegationId: string) {
  return yield* listPresentItemsOfDelegationsSteps(q, [delegationId]);
}

export function* listPresentItemsOfDelegationsSteps(q: Q, delegationIds: readonly string[]) {
  const { workItem, workItemSpecification, workItemTask } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        id: workItem.id,
        delegationId: workItem.delegationId,
        linearIssueId: workItem.linearIssueId,
        identifier: itemKeySql(workItem),
        title: workItem.title,
        state: workItem.state,
        cancelRequested: workItem.cancelRequested,
        mode: workItemTask.mode,
        delivery: workItem.delivery,
        deliveredHead: workItem.deliveredHead,
        brief: workItem.brief,
      })
      .from(workItem)
      .leftJoin(workItemTask, eq(workItemTask.itemId, workItem.id))
      .leftJoin(workItemSpecification, eq(workItemSpecification.itemId, workItem.id))
      .where(
        and(
          inArray(workItem.delegationId, [...delegationIds]),
          isNotNull(workItem.linearIssueId),
          sql`COALESCE(${workItemSpecification.present},1)=1`,
        ),
      )
      .orderBy(asc(workItem.position), asc(workItem.id)),
  );
  return rows.map((row): DependencyItem => ({
    ...row,
    linearIssueId: row.linearIssueId!,
    state: row.state as WorkItemState,
    mode: row.mode as TaskMode | null,
    brief: row.brief === null ? null : JSON.stringify(row.brief),
  }));
}

function storedText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

export function* readDependencySnapshotSteps(q: Q, itemId: string) {
  return (yield* listDependencySnapshotsSteps(q, [itemId])).get(itemId) ?? null;
}

export function* listDependencySnapshotsSteps(q: Q, itemIds: readonly string[]) {
  const { itemDependencySnapshot } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        itemId: itemDependencySnapshot.itemId,
        generation: itemDependencySnapshot.generation,
        scope: itemDependencySnapshot.scope,
        blockerStates: itemDependencySnapshot.blockerStates,
        blockerKeys: itemDependencySnapshot.blockerKeys,
        externalEvidence: itemDependencySnapshot.externalEvidence,
        workspaceId: itemDependencySnapshot.workspaceId,
      })
      .from(itemDependencySnapshot)
      .where(inArray(itemDependencySnapshot.itemId, [...itemIds])),
  );
  return new Map(
    rows.map((row) => [
      row.itemId,
      {
        generation: row.generation,
        scope: storedText(row.scope),
        blockerStates: storedText(row.blockerStates),
        blockerKeys: storedText(row.blockerKeys),
        externalEvidence: storedText(row.externalEvidence),
        workspaceId: row.workspaceId,
      } satisfies DependencySnapshot,
    ]),
  );
}

export function* dependencySnapshotGenerationSteps(q: Q, itemId: string) {
  const { itemDependencySnapshot } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ generation: itemDependencySnapshot.generation })
      .from(itemDependencySnapshot)
      .where(eq(itemDependencySnapshot.itemId, itemId)),
  );
  return row?.generation;
}

export function* delegationHasItemWithoutSnapshotSteps(q: Q, delegationId: string) {
  const { workItem } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: workItem.id })
      .from(workItem)
      .where(
        and(
          eq(workItem.delegationId, delegationId),
          notInArray(workItem.state, ["completed", "merged", "cancelled"]),
          isNotNull(workItem.linearIssueId),
          sql`NOT EXISTS(SELECT 1 FROM work_item_specification p WHERE p.item_id=${workItem.id} AND p.present=0)`,
          sql`NOT EXISTS(SELECT 1 FROM item_dependency_snapshot s WHERE s.item_id=${workItem.id})`,
        ),
      )
      .limit(1),
  );
  return row !== undefined;
}

export async function delegationHasItemWithoutSnapshot(
  store: Db,
  delegationId: string,
): Promise<boolean> {
  return store.run((q) => delegationHasItemWithoutSnapshotSteps(q, delegationId));
}

export function* delegationHasReconciliationWorkSteps(q: Q, delegationId: string) {
  const { workItem } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: workItem.id })
      .from(workItem)
      .where(
        and(
          eq(workItem.delegationId, delegationId),
          sql`(EXISTS(SELECT 1 FROM item_reconciliation_request r WHERE r.item_id=${workItem.id})
            OR EXISTS(SELECT 1 FROM item_reconciliation_effect e WHERE e.item_id=${workItem.id}))`,
        ),
      )
      .limit(1),
  );
  return row !== undefined;
}

export async function delegationHasReconciliationWork(
  store: Db,
  delegationId: string,
): Promise<boolean> {
  return store.run((q) => delegationHasReconciliationWorkSteps(q, delegationId));
}

export function* listBlocksOfSteps(q: Q, blockedLinearIssueIds: string[]) {
  if (blockedLinearIssueIds.length === 0) return [];
  const { workDependency } = q.t;
  return yield* q.all(
    q.orm
      .select({
        blockerLinearIssueId: workDependency.blockerRef,
        blockedLinearIssueId: workDependency.blockedRef,
      })
      .from(workDependency)
      .where(
        and(
          eq(workDependency.blockerKind, LINEAR_PROVIDER),
          eq(workDependency.blockedKind, LINEAR_PROVIDER),
          inArray(workDependency.blockedRef, blockedLinearIssueIds),
        ),
      ),
  );
}

export function* latestIssueIdentifierSteps(q: Q, linearIssueId: string) {
  const { workItem } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ identifier: workItem.linearIdentifier })
      .from(workItem)
      .where(and(eq(workItem.linearIssueId, linearIssueId), isNotNull(workItem.linearIdentifier)))
      .orderBy(desc(workItem.createdAt), desc(workItem.id))
      .limit(1),
  );
  return row?.identifier ?? undefined;
}

type NewDependencySnapshot = {
  itemId: string;
  workspaceId: string;
  generation: number;
  scope: string;
  blockerStates: string;
  blockerKeys: string;
  externalEvidence?: string;
};

export function* saveDependencySnapshotSteps(q: Q, snapshot: NewDependencySnapshot) {
  const { itemDependencySnapshot } = q.t;
  yield* q.exec(
    q.orm
      .insert(itemDependencySnapshot)
      .values({
        itemId: snapshot.itemId,
        workspaceId: snapshot.workspaceId,
        generation: snapshot.generation,
        scope: JSON.parse(snapshot.scope),
        blockerStates: JSON.parse(snapshot.blockerStates),
        blockerKeys: JSON.parse(snapshot.blockerKeys),
        externalEvidence: JSON.parse(snapshot.externalEvidence ?? "{}"),
      })
      .onConflictDoUpdate({
        target: itemDependencySnapshot.itemId,
        set: {
          generation: sql`excluded.generation`,
          scope: sql`excluded.scope`,
          blockerStates: sql`excluded.blocker_states`,
          blockerKeys: sql`excluded.blocker_keys`,
          externalEvidence: sql`excluded.external_evidence`,
        },
        setWhere: sql`${itemDependencySnapshot.workspaceId}=excluded.workspace_id`,
      }),
  );
}

export function* listManagedBlockerItemsSteps(
  q: Q,
  input: { workspaceId: string; issueId: string; itemId: string; withRepository?: true },
) {
  const { linearSession, remoteMergeFact, workItem, workItemRepository, workItemTask, workspace } =
    q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        state: workItem.state,
        mode: workItemTask.mode,
        cancelRequested: workItem.cancelRequested,
        mergeSha: remoteMergeFact.mergeSha,
        delivery: workItem.delivery,
        deliveredHead: workItem.deliveredHead,
        owner: workItemRepository.owner,
        repo: workItemRepository.repo,
      })
      .from(workItem)
      .innerJoin(linearSession, eq(linearSession.sessionId, workItem.sessionKey))
      .innerJoin(workspace, eq(workspace.linearOrganizationId, linearSession.organizationId))
      .leftJoin(workItemTask, eq(workItemTask.itemId, workItem.id))
      .leftJoin(remoteMergeFact, eq(remoteMergeFact.itemId, workItem.id))
      .leftJoin(workItemRepository, eq(workItemRepository.itemId, workItem.id))
      .where(
        and(
          eq(workspace.id, input.workspaceId),
          eq(workItem.linearIssueId, input.issueId),
          ne(
            workItem.delegationId,
            sql`(SELECT delegation_id FROM work_item WHERE id=${input.itemId})`,
          ),
          sql`NOT EXISTS(SELECT 1 FROM work_item_specification p WHERE p.item_id=${workItem.id} AND p.present=0)`,
        ),
      )
      .orderBy(asc(workItem.createdAt), asc(workItem.id)),
  );
  return rows.map(({ owner, repo, ...row }): ManagedBlockerItem => ({
    ...row,
    state: row.state as WorkItemState,
    mode: row.mode as TaskMode | null,
    ...(input.withRepository
      ? { repository: owner !== null && repo !== null ? repositoryIdOf({ owner, repo }) : null }
      : {}),
  }));
}

export function* missingSnapshotTargetsSteps(q: Q) {
  const { workItem, linearSession, workspace: w, workItemSpecification: spec } = q.t;
  const { itemDependencySnapshot: snapshot } = q.t;
  const done = ["completed", "merged", "cancelled"];
  const picked = alias(workItem, "picked");
  const s = alias(linearSession, "s");
  const i = alias(workItem, "i");
  const openSession = alias(linearSession, "open_session");
  const gap = alias(workItem, "gap");
  const absent = (item: { id: typeof i.id | typeof gap.id }) =>
    exists(
      q.orm
        .select({ one: sql`1` })
        .from(spec)
        .where(and(eq(spec.itemId, item.id), eq(spec.present, 0))),
    );
  const first = q.orm
    .select({ id: i.id })
    .from(i)
    .innerJoin(
      openSession,
      and(eq(openSession.sessionId, i.sessionKey), isNull(openSession.stoppedAt)),
    )
    .where(and(eq(i.delegationId, picked.delegationId), notInArray(i.state, done), not(absent(i))))
    .orderBy(asc(i.position), asc(i.id))
    .limit(1);
  const unsnapshotted = q.orm
    .select({ one: sql`1` })
    .from(gap)
    .where(
      and(
        eq(gap.delegationId, picked.delegationId),
        notInArray(gap.state, done),
        not(absent(gap)),
        not(
          exists(
            q.orm
              .select({ one: sql`1` })
              .from(snapshot)
              .where(eq(snapshot.itemId, gap.id)),
          ),
        ),
      ),
    );
  return yield* q.all(
    q.orm
      .select({ itemId: picked.id, workspaceId: w.id })
      .from(picked)
      .innerJoin(s, eq(s.sessionId, picked.sessionKey))
      .innerJoin(w, eq(w.linearOrganizationId, s.organizationId))
      .where(
        and(
          sql`${picked.id} = (${first})`,
          sql`COALESCE(${picked.taskKey}, '') NOT LIKE 'webhook-intake:%'`,
          sql.raw(delegationHasOpenWork("picked.delegation_id")),
          isNull(s.stoppedAt),
          exists(unsnapshotted),
        ),
      ),
  );
}

export type ItemDependencyTarget = {
  id: string;
  delegationId: string;
  key: string;
  state: WorkItemState;
  cancelRequested: number;
  mode: TaskMode | null;
  issue: DependencyNode | null;
};

export function* readItemDependencyTargetSteps(q: Q, itemId: string) {
  const { workItem, workItemSpecification, workItemTask } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        id: workItem.id,
        delegationId: workItem.delegationId,
        key: itemKeySql(workItem),
        state: workItem.state,
        cancelRequested: workItem.cancelRequested,
        mode: workItemTask.mode,
        issueProvider: workItem.issueProvider,
        issueExternalId: workItem.issueExternalId,
      })
      .from(workItem)
      .leftJoin(workItemTask, eq(workItemTask.itemId, workItem.id))
      .leftJoin(workItemSpecification, eq(workItemSpecification.itemId, workItem.id))
      .where(
        and(
          eq(workItem.id, itemId),
          isNull(workItem.linearIssueId),
          sql`COALESCE(${workItemSpecification.present},1)=1`,
        ),
      ),
  );
  if (!row) return null;
  const { issueProvider, issueExternalId, ...item } = row;
  return {
    ...item,
    state: item.state as WorkItemState,
    mode: item.mode as TaskMode | null,
    issue:
      issueProvider !== null && issueExternalId !== null
        ? { kind: issueProvider, ref: issueExternalId }
        : null,
  } satisfies ItemDependencyTarget;
}

export type DependencyBlockerItem = {
  id: string;
  key: string;
  state: WorkItemState;
  mode: TaskMode | null;
  cancelRequested: number;
  mergeSha: string | null;
  delivery: Delivery;
  deliveredHead: string | null;
  splitClosed: boolean;
  completedWithoutChange: boolean;
};

export function dependencyNodeKey(node: DependencyNode): string {
  return `${node.kind}:${node.ref}`;
}

/* Why: The work items behind each dependency end, oldest first: the work item itself, or every work item that holds the outside issue. An end with no work item is missing from the map. With `forItemId`, an outside issue finds no work started in another workspace than that item's, because two workspaces' sources can use the same issue id. */
export function* listDependencyBlockerItemsSteps(
  q: Q,
  nodes: readonly DependencyNode[],
  forItemId?: string,
) {
  const { remoteMergeFact, workItem, workItemSpecification, workItemTask, workStart, question } =
    q.t;
  const own = alias(workStart, "own_start");
  const elsewhere =
    forItemId === undefined
      ? undefined
      : not(
          exists(
            q.orm
              .select({ one: sql`1` })
              .from(workStart)
              .innerJoin(own, eq(own.itemId, forItemId))
              .where(
                and(eq(workStart.itemId, workItem.id), ne(workStart.workspaceId, own.workspaceId)),
              ),
          ),
        );
  const itemIds = nodes.filter((node) => node.kind === ITEM_DEPENDENCY).map((node) => node.ref);
  const issues = nodes.filter((node) => node.kind !== ITEM_DEPENDENCY);
  const found = new Map<string, DependencyBlockerItem[]>();
  if (itemIds.length === 0 && issues.length === 0) return found;
  const rows = yield* q.all(
    q.orm
      .select({
        id: workItem.id,
        key: itemKeySql(workItem),
        state: workItem.state,
        mode: workItemTask.mode,
        cancelRequested: workItem.cancelRequested,
        mergeSha: remoteMergeFact.mergeSha,
        delivery: workItem.delivery,
        deliveredHead: workItem.deliveredHead,
        completedWithoutChange: exists(
          q.orm
            .select({ one: sql`1` })
            .from(question)
            .where(
              and(
                eq(question.itemId, workItem.id),
                eq(question.runId, workItem.currentRunId),
                eq(question.status, "answered"),
                isNull(question.cancelledAt),
                eq(question.reason, NOTHING_TO_PUBLISH_REASON),
                eq(question.answer, COMPLETE_WITHOUT_CHANGE),
              ),
            ),
        ).mapWith(Boolean),
        issueProvider: workItem.issueProvider,
        issueExternalId: workItem.issueExternalId,
      })
      .from(workItem)
      .leftJoin(workItemTask, eq(workItemTask.itemId, workItem.id))
      .leftJoin(remoteMergeFact, eq(remoteMergeFact.itemId, workItem.id))
      .leftJoin(workItemSpecification, eq(workItemSpecification.itemId, workItem.id))
      .where(
        and(
          sql`COALESCE(${workItemSpecification.present},1)=1`,
          or(
            itemIds.length ? inArray(workItem.id, itemIds) : undefined,
            ...issues.map((node) =>
              and(
                eq(workItem.issueProvider, node.kind),
                eq(workItem.issueExternalId, node.ref),
                elsewhere,
              ),
            ),
          ),
        ),
      )
      .orderBy(asc(workItem.createdAt), asc(workItem.id)),
  );
  const { issueSplit } = q.t;
  const closedSplits =
    rows.length === 0
      ? []
      : yield* q.all(
          q.orm
            .select({ itemId: issueSplit.itemId })
            .from(issueSplit)
            .where(
              and(
                inArray(
                  issueSplit.itemId,
                  rows.map((row) => row.id),
                ),
                isNotNull(issueSplit.closedAt),
              ),
            ),
        );
  const splitClosed = new Set(closedSplits.map((row) => row.itemId));
  const wanted = new Set(itemIds);
  for (const { issueProvider, issueExternalId, ...row } of rows) {
    const item: DependencyBlockerItem = {
      ...row,
      state: row.state as WorkItemState,
      mode: row.mode as TaskMode | null,
      splitClosed: splitClosed.has(row.id),
    };
    const keys = [
      ...(wanted.has(row.id) ? [dependencyNodeKey({ kind: ITEM_DEPENDENCY, ref: row.id })] : []),
      ...(issueProvider !== null && issueExternalId !== null
        ? [dependencyNodeKey({ kind: issueProvider, ref: issueExternalId })]
        : []),
    ];
    for (const key of keys) found.set(key, [...(found.get(key) ?? []), item]);
  }
  return found;
}

/* Why: The landed work items behind what blocked `itemId`, with their last run's checkpoint. An outside issue counts while its edge is stored: closing the issue in its source removes the edge. */
export function* landedItemBlockersSteps(q: Q, itemId: string) {
  const { run, workItem } = q.t;
  const nodes = yield* listItemBlockerNodesSteps(q, { id: itemId });
  const found = yield* listDependencyBlockerItemsSteps(q, nodes, itemId);
  const landed = [...found.values()].flatMap((items) => {
    const latest = items.findLast((item) => item.state !== "cancelled");
    return latest?.state === "merged" || latest?.state === "completed" ? [latest.id] : [];
  });
  if (landed.length === 0) return [];
  const rows = yield* q.all(
    q.orm
      .select({
        id: workItem.id,
        identifier: itemKeySql(workItem),
        checkpoint: jsonText(run.checkpoint),
      })
      .from(workItem)
      .leftJoin(run, eq(run.id, workItem.currentRunId))
      .where(inArray(workItem.id, landed))
      .orderBy(asc(workItem.createdAt), asc(workItem.id)),
  );
  return rows.map((row) => ({ ...row, checkpoint: row.checkpoint as string | null }));
}
