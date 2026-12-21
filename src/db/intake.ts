import {
  and,
  asc,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  like,
  ne,
  notExists,
  notInArray,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  delegationHasOpenWork,
  delegationIssueIdSql,
  LINEAR_PROVIDER,
  parentTaskKeySql,
  type WorkItemState,
} from "../core";
import { type Q, type Steps } from "./db";
import { itemKeySql, pawsSessionIdOf } from "./item-key";
import { jsonField, jsonText } from "./json-text";

const FINISHED = ["completed", "merged", "cancelled"];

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

export function* readDelegatedIntakeSteps(
  q: Q,
  linearIssueId: string,
  taskKey: string,
): Steps<{ delegationId: string; linearIdentifier: string; title: string } | null> {
  const { workItem } = q.t;
  return (
    (yield* q.one(
      q.orm
        .select({
          delegationId: workItem.delegationId,
          linearIdentifier: sql<string>`COALESCE(${jsonField(workItem.brief, "epic", "identifier")}, ${workItem.linearIdentifier})`,
          title: sql<string>`COALESCE(${jsonField(workItem.brief, "epic", "title")}, ${workItem.title})`,
        })
        .from(workItem)
        .where(
          and(
            sql`${sql.raw(delegationIssueIdSql("work_item"))} = ${linearIssueId}`,
            sql`${sql.raw(parentTaskKeySql("work_item"))} = ${taskKey}`,
          ),
        )
        .orderBy(asc(workItem.createdAt), asc(workItem.id))
        .limit(1),
    )) ?? null
  );
}

/** The items of a Linear delegation: those that came from a Linear issue. */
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

type IntakeItem = Omit<IntakeItemRow, "state" | "version"> & {
  createdAt: number;
  brief: string | undefined;
  taskKey: string;
  sessionKey: string | null;
};

export function* webhookIntakeItemSteps(q: Q, sessionId: string): Steps<IntakeItemRow | undefined> {
  const { workItem } = q.t;
  const item = yield* q.one(
    q.orm
      .select()
      .from(workItem)
      .where(eq(workItem.taskKey, `webhook-intake:${sessionId}`)),
  );
  if (!item || item.linearIssueId === null || item.linearIdentifier === null) return undefined;
  return {
    ...item,
    linearIssueId: item.linearIssueId,
    linearIdentifier: item.linearIdentifier,
    state: item.state as WorkItemState,
  };
}

/**
 * The provider-neutral issue reference of an item that came from a Linear issue, and the
 * Paws session of its Linear agent session when it has one.
 */
function linearIssueRefColumns(item: {
  linearIssueId: string;
  linearIdentifier: string;
  sessionKey: string | null;
}) {
  return {
    issueProvider: LINEAR_PROVIDER,
    issueExternalId: item.linearIssueId,
    issueKey: item.linearIdentifier,
    ...(item.sessionKey ? { sessionId: pawsSessionIdOf(item.sessionKey) } : {}),
  };
}

export function* insertIntakeItemSteps(q: Q, item: IntakeItem, pending = false): Steps<void> {
  const brief = item.brief === undefined ? item.brief : JSON.parse(item.brief);
  const { workItem } = q.t;
  const insert = q.orm
    .insert(workItem)
    .values({ ...item, ...linearIssueRefColumns(item), brief, state: "queued", version: 0 });
  if (pending) yield* q.exec(insert.onConflictDoNothing());
  else yield* q.exec(insert);
}

export function* hydrateWebhookIntakeSteps(q: Q, item: IntakeItem): Steps<void> {
  const { workItem } = q.t;
  const { id, createdAt: _createdAt, brief, ...fields } = item;
  const updated = yield* q.one(
    q.orm
      .update(workItem)
      .set({
        ...fields,
        ...linearIssueRefColumns(item),
        brief: brief === undefined ? null : JSON.parse(brief),
      })
      .where(
        and(
          eq(workItem.id, id),
          eq(workItem.state, "queued"),
          eq(workItem.cancelRequested, 0),
          like(workItem.taskKey, "webhook-intake:%"),
        ),
      )
      .returning({ id: workItem.id }),
  );
  if (!updated) throw new Error("Webhook intake was superseded");
}

export function* insertItemContinuationSteps(
  q: Q,
  itemId: string,
  previousItemId: string,
  branch: string,
): Steps<void> {
  yield* q.exec(q.orm.insert(q.t.itemContinuation).values({ itemId, previousItemId, branch }));
}

function* stopParentDelegationsSteps(q: Q, matches: SQL, now: number): Steps<boolean> {
  const { parentDelegation, parentDelegationIssue } = q.t;
  const active = and(matches, isNull(parentDelegation.stoppedAt));
  yield* q.exec(
    q.orm
      .update(parentDelegationIssue)
      .set({ releasedAt: now })
      .where(
        and(
          isNull(parentDelegationIssue.releasedAt),
          inArray(
            parentDelegationIssue.parentDelegationId,
            q.orm
              .select({ delegationId: parentDelegation.delegationId })
              .from(parentDelegation)
              .where(active),
          ),
        ),
      ),
  );
  const stopped = yield* q.all(
    q.orm
      .update(parentDelegation)
      .set({ stoppedAt: now })
      .where(active)
      .returning({ delegationId: parentDelegation.delegationId }),
  );
  return stopped.length > 0;
}

export function* stopSessionParentDelegationSteps(
  q: Q,
  sessionId: string,
  now: number,
): Steps<boolean> {
  return yield* stopParentDelegationsSteps(q, eq(q.t.parentDelegation.sessionId, sessionId), now);
}

export function* stopIssueParentDelegationSteps(
  q: Q,
  issue: { parentIssueId: string; organizationId: string },
  now: number,
): Steps<boolean> {
  const { parentDelegation } = q.t;
  return yield* stopParentDelegationsSteps(
    q,
    and(
      eq(parentDelegation.parentIssueId, issue.parentIssueId),
      eq(parentDelegation.organizationId, issue.organizationId),
    )!,
    now,
  );
}

type ActiveParentDelegation = {
  delegationId: string;
  parentIssueId: string;
  parentIdentifier: string;
  title: string;
};

export function* readActiveParentDelegationSteps(
  q: Q,
  parentIssueId: string,
): Steps<ActiveParentDelegation | null> {
  const { parentDelegation } = q.t;
  return (
    (yield* q.one(
      q.orm
        .select({
          delegationId: parentDelegation.delegationId,
          parentIssueId: parentDelegation.parentIssueId,
          parentIdentifier: parentDelegation.parentIdentifier,
          title: parentDelegation.title,
        })
        .from(parentDelegation)
        .where(
          and(
            eq(parentDelegation.parentIssueId, parentIssueId),
            isNull(parentDelegation.stoppedAt),
          ),
        )
        .orderBy(asc(parentDelegation.createdAt), asc(parentDelegation.delegationId))
        .limit(1),
    )) ?? null
  );
}

type UnlandedAttempt = { id: string; linearIdentifier: string; branchName: string };

export function* readUnlandedAttemptSteps(
  q: Q,
  linearIssueId: string,
): Steps<UnlandedAttempt | null> {
  const { run, workItem } = q.t;
  return (
    (yield* q.one(
      q.orm
        .select({
          id: workItem.id,
          linearIdentifier: itemKeySql(workItem),
          branchName: workItem.branchName,
        })
        .from(workItem)
        .where(
          and(
            eq(workItem.linearIssueId, linearIssueId),
            notInArray(workItem.state, ["merged", "completed"]),
            like(workItem.branchName, "paws/%"),
            exists(
              q.orm
                .select({ one: sql`1` })
                .from(run)
                .where(eq(run.itemId, workItem.id)),
            ),
          ),
        )
        .orderBy(desc(workItem.createdAt), desc(workItem.id))
        .limit(1),
    )) ?? null
  );
}

export function* emptyFailedAttemptsSteps(
  q: Q,
  issueId: string,
  sessionId: string,
): Steps<string[]> {
  const { job, linearConversation, linearSession, linearSessionCleanupBlock } = q.t;
  const { parentDelegationIssue, run, workItem } = q.t;
  const item = alias(workItem, "item");
  const sibling = alias(workItem, "sibling");
  const previous = alias(linearSession, "previous");
  const incoming = alias(linearSession, "incoming");
  const epicType = sql`jsonb_typeof(${item.brief} -> 'epic')`;
  const rows = yield* q.all(
    q.orm
      .select({ id: item.id })
      .from(item)
      .innerJoin(previous, eq(previous.sessionId, item.sessionKey))
      .innerJoin(
        incoming,
        and(
          eq(incoming.sessionId, sessionId),
          eq(incoming.organizationId, previous.organizationId),
          eq(incoming.oauthClientId, previous.oauthClientId),
          eq(incoming.appUserId, previous.appUserId),
          eq(incoming.teamId, previous.teamId),
        ),
      )
      .where(
        and(
          eq(item.linearIssueId, issueId),
          ne(item.sessionKey, incoming.sessionId),
          eq(item.state, "failed"),
          eq(item.cancelRequested, 1),
          isNull(item.currentRunId),
          isNull(item.checkpoint),
          notExists(
            q.orm
              .select({ one: sql`1` })
              .from(parentDelegationIssue)
              .where(eq(parentDelegationIssue.delegationId, item.delegationId)),
          ),
          sql`${epicType} = 'null'`,
          notExists(
            q.orm
              .select({ one: sql`1` })
              .from(sibling)
              .where(and(eq(sibling.delegationId, item.delegationId), ne(sibling.id, item.id))),
          ),
          notExists(
            q.orm
              .select({ one: sql`1` })
              .from(run)
              .where(eq(run.itemId, item.id)),
          ),
          notExists(
            q.orm
              .select({ one: sql`1` })
              .from(job)
              .where(
                and(
                  sql`${jsonField(job.payload, "itemId")} = ${item.id}`,
                  inArray(job.status, ["pending", "running"]),
                ),
              ),
          ),
          notExists(
            q.orm
              .select({ one: sql`1` })
              .from(linearConversation)
              .where(
                and(eq(linearConversation.itemId, item.id), eq(linearConversation.blocked, 1)),
              ),
          ),
          notExists(
            q.orm
              .select({ one: sql`1` })
              .from(linearSessionCleanupBlock)
              .where(eq(linearSessionCleanupBlock.sessionId, item.sessionKey)),
          ),
        ),
      )
      .orderBy(asc(item.id)),
  );
  return rows.map((row) => row.id);
}

export function* issueHasUnfinishedItemSteps(
  q: Q,
  linearIssueId: string,
  exceptId?: string,
): Steps<boolean> {
  const { workItem } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: workItem.id })
      .from(workItem)
      .where(
        and(
          eq(workItem.linearIssueId, linearIssueId),
          notInArray(workItem.state, FINISHED),
          exceptId ? ne(workItem.id, exceptId) : undefined,
        ),
      )
      .limit(1),
  );
  return row !== undefined;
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

/**
 * Whether an item came from Linear: it has a Linear issue or a Linear session. Null when there is
 * no such item.
 */
export function* itemFromLinearSteps(q: Q, itemId: string): Steps<boolean | null> {
  const { workItem } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ issueId: workItem.linearIssueId, sessionKey: workItem.sessionKey })
      .from(workItem)
      .where(eq(workItem.id, itemId)),
  );
  if (!row) return null;
  return row.issueId !== null || row.sessionKey !== null;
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
  // Work started in Paws has no Linear session; its start names its workspace.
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

export function* readPublicationIdentitySteps(
  q: Q,
  itemId: string,
): Steps<PublicationIdentity | null> {
  const { linearSession, run, workItem, workItemSpecification, workspace, workspaceUser } = q.t;
  const i = alias(workItem, "i");
  const p = alias(workItemSpecification, "p");
  const r = alias(run, "r");
  const s = alias(linearSession, "s");
  const w = alias(workspace, "w");
  const owner = q.orm
    .select({ id: workspaceUser.linearUserId })
    .from(workspaceUser)
    .where(eq(workspaceUser.id, i.ownerUserId));
  const row = yield* q.one(
    q.orm
      .select({
        delegationId: i.delegationId,
        workspaceId: w.id,
        checkpoint: jsonText(i.checkpoint),
        runId: r.id,
        agent: r.agent,
        runKind: r.kind,
        runStatus: r.status,
        specificationHash: p.hash,
        specificationRevision: p.revision,
        sessionId: s.sessionId,
        sessionGeneration: s.generation,
        organizationId: s.organizationId,
        teamId: s.teamId,
        clientId: s.oauthClientId,
        appUserId: s.appUserId,
        creatorId: s.creatorId,
        actorId: sql<string | null>`COALESCE((${owner}), ${i.delegatedBy}, ${s.creatorId})`,
      })
      .from(i)
      .innerJoin(p, and(eq(p.itemId, i.id), eq(p.present, 1)))
      .innerJoin(r, and(eq(r.id, i.currentRunId), eq(r.itemId, i.id)))
      .innerJoin(s, eq(s.sessionId, i.sessionKey))
      .innerJoin(w, eq(w.linearOrganizationId, s.organizationId))
      .where(
        and(
          eq(i.id, itemId),
          inArray(i.state, ["verifying", "merge_queue"]),
          eq(i.cancelRequested, 0),
          sql.raw(delegationHasOpenWork("i.delegation_id")),
          isNull(s.stoppedAt),
          isNotNull(s.teamId),
          isNotNull(s.appUserId),
          isNotNull(s.oauthClientId),
        ),
      ),
  );
  return (row as PublicationIdentity | undefined) ?? null;
}
