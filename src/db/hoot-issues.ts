import { and, desc, eq, isNotNull, like, lt, or } from "drizzle-orm";
import { LINEAR_PROVIDER } from "../core";
import { type Db, type Q, type Steps } from "./db";
import { readSettingSteps } from "./settings";
import { getWorkItemSteps, type WorkItemRecord } from "./items";

const authKey = (kind: HootStateKind, id: string) => `integration.hoot.${kind}:${id}`;
type HootStateKind = "request" | "provider" | "code" | "grant";

export function* readHootStateSteps<T>(q: Q, kind: HootStateKind, id: string): Steps<T | null> {
  const row = yield* readSettingSteps(q, authKey(kind, id));
  return row === null ? null : (JSON.parse(row) as T);
}

export function* putHootStateSteps(
  q: Q,
  kind: HootStateKind,
  id: string,
  value: unknown,
  now: number,
): Steps<void> {
  const { setting } = q.t;
  yield* q.exec(
    q.orm.insert(setting).values({
      key: authKey(kind, id),
      value: JSON.stringify(value),
      updatedAt: now,
    }),
  );
}

export function* takeHootStateSteps<T>(q: Q, kind: HootStateKind, id: string): Steps<T | null> {
  const { setting } = q.t;
  const row = yield* q.one(
    q.orm
      .delete(setting)
      .where(eq(setting.key, authKey(kind, id)))
      .returning({ value: setting.value }),
  );
  return row ? (JSON.parse(row.value) as T) : null;
}

export function* takeHootSignInsSteps(q: Q) {
  const { setting } = q.t;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(setting)
      .where(or(like(setting.key, authKey("grant", "%")), like(setting.key, authKey("code", "%"))))
      .for("update"),
  );
  const saved: { lineage: string; secret: string }[] = [];
  for (const row of rows) {
    const grant = JSON.parse(row.value) as { lineage: string; secret: string | null };
    if (grant.secret === null) continue;
    saved.push({ lineage: grant.lineage, secret: grant.secret });
    yield* q.exec(q.orm.delete(setting).where(eq(setting.key, row.key)));
  }
  return saved;
}

export function* pruneHootStatesSteps(q: Q, now: number, grantMs: number, pendingMs: number) {
  const { setting } = q.t;
  for (const kind of ["request", "provider", "code", "grant"] as const) {
    yield* q.exec(
      q.orm
        .delete(setting)
        .where(
          and(
            like(setting.key, authKey(kind, "%")),
            lt(setting.updatedAt, now - (kind === "grant" ? grantMs : pendingMs)),
          ),
        ),
    );
  }
}

const hootWriteKey = (issueId: string) => `integration.hoot.write:${issueId}`;

// Invariant: Reservations also mark earlier Linear issues as review-only. Never prune them with connection grants.
export function wasHootIssue(store: Db, id: string) {
  return store.run(function* (q) {
    return (yield* readSettingSteps(q, hootWriteKey(id))) !== null;
  });
}

export function reserveHootWrite(store: Db, id: string, digest: string) {
  const key = hootWriteKey(id);
  return store.transaction(function* (q) {
    const { setting } = q.t;
    yield* q.exec(
      q.orm
        .insert(setting)
        .values({ key, value: digest, updatedAt: Date.now() })
        .onConflictDoNothing(),
    );
    return (yield* readSettingSteps(q, key)) === digest;
  });
}

export function* markHootSplitSteps(
  q: Q,
  parent: { linearIssueId: string; sessionKey: string | null },
  issueIds: readonly string[],
  now: number,
) {
  if (!(yield* hootReviewOnlySteps(q, parent)) || issueIds.length === 0) return;
  yield* q.exec(
    q.orm
      .insert(q.t.setting)
      .values(
        issueIds.map((id) => ({
          key: hootWriteKey(id),
          value: `split:${parent.linearIssueId}`,
          updatedAt: now,
        })),
      )
      .onConflictDoNothing(),
  );
}

function* linearProvenanceSteps(
  q: Q,
  item: { linearIssueId: string | null; sessionKey: string | null },
): Steps<string[]> {
  const { linearSession, parentDelegationIssue, parentDelegation } = q.t;
  const issues = item.linearIssueId === null ? [] : [item.linearIssueId];
  if (item.sessionKey) {
    const session = yield* q.one(
      q.orm
        .select({ issueId: linearSession.issueId })
        .from(linearSession)
        .where(eq(linearSession.sessionId, item.sessionKey)),
    );
    const parent = yield* q.one(
      q.orm
        .select({ issueId: parentDelegation.parentIssueId })
        .from(parentDelegationIssue)
        .innerJoin(
          parentDelegation,
          eq(parentDelegation.delegationId, parentDelegationIssue.parentDelegationId),
        )
        .where(eq(parentDelegationIssue.sessionId, item.sessionKey)),
    );
    if (session?.issueId) issues.push(session.issueId);
    if (parent?.issueId) issues.push(parent.issueId);
  }
  return issues;
}

const MAX_ANCESTRY = 32;

/* Invariant: Answers true when it can't rule Hoot out: a missing item, or a chain of parents that is too long or loops. */
export function* hootReviewOnlySteps(
  q: Q,
  item: { id?: string; linearIssueId: string | null; sessionKey: string | null },
): Steps<boolean> {
  const { issueSplit, issueSplitPart, workItem } = q.t;
  const issues = item.id === undefined ? yield* linearProvenanceSteps(q, item) : [];
  let next = item.id ?? null;
  for (let depth = 0; next !== null; depth++) {
    if (depth >= MAX_ANCESTRY || (yield* readSettingSteps(q, hootWriteKey(next))) !== null)
      return true;
    const row = yield* q.one(
      q.orm
        .select({
          linearIssueId: workItem.linearIssueId,
          sessionKey: workItem.sessionKey,
          sourceIssueId: workItem.issueExternalId,
          parentItemId: workItem.parentItemId,
        })
        .from(workItem)
        .where(eq(workItem.id, next)),
    );
    if (!row) return true;
    if (row.sourceIssueId !== null) issues.push(row.sourceIssueId);
    issues.push(...(yield* linearProvenanceSteps(q, row)));
    next = row.parentItemId;
  }
  const seen = new Set<string>();
  while (issues.length > 0) {
    const id = issues.pop()!;
    if (seen.has(id)) continue;
    if (seen.size >= MAX_ANCESTRY) return true; // Invariant: An unbounded ancestry must not permit an automatic merge.
    seen.add(id);
    if ((yield* readSettingSteps(q, hootWriteKey(id))) !== null) return true;
    const split = yield* q.one(
      q.orm
        .select({ issueId: issueSplit.parentIssueId })
        .from(issueSplitPart)
        .innerJoin(issueSplit, eq(issueSplit.id, issueSplitPart.splitId))
        .where(eq(issueSplitPart.issueId, id)),
    );
    if (split?.issueId) issues.push(split.issueId);
  }
  return false;
}

type LinearIssueScope = { organizationId: string; id: string };

/* Security: Work the Linear plugin started has no Linear session. Its workspace must be the one of the Linear organization that asks. */
const pluginIssueWhere = (q: Q, scope: LinearIssueScope) =>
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

export async function hootItemState(
  store: Db,
  scope: { organizationId: string; teamId: string; projectId: string; id: string },
) {
  return store.run(function* (q) {
    const { linearSession, workItem, workspace, workStart } = q.t;
    const row = yield* q.one(
      q.orm
        .select({ state: workItem.state })
        .from(workItem)
        .leftJoin(linearSession, eq(linearSession.sessionId, workItem.sessionKey))
        .leftJoin(workStart, eq(workStart.itemId, workItem.id))
        .leftJoin(workspace, eq(workspace.id, workStart.workspaceId))
        .where(
          or(
            and(
              eq(workItem.linearIssueId, scope.id),
              eq(workItem.projectId, scope.projectId),
              eq(linearSession.organizationId, scope.organizationId),
              eq(linearSession.teamId, scope.teamId),
            ),
            pluginIssueWhere(q, scope),
          ),
        )
        .orderBy(desc(workItem.createdAt), desc(workItem.id))
        .limit(1),
    );
    return row?.state ?? null;
  });
}

/* Invariant: Mark Paws work Hoot started, in the transaction that saves it and before it can start. The mark is the work's permanent review-only provenance, like a Hoot issue's, and it scopes which work items Hoot may read the status of. */
export function* markHootWorkSteps(q: Q, itemId: string, now: number): Steps<void> {
  yield* q.exec(
    q.orm
      .insert(q.t.setting)
      .values({ key: hootWriteKey(itemId), value: "hoot:work", updatedAt: now })
      .onConflictDoNothing(),
  );
}

export function* hootWorkSteps(
  q: Q,
  itemId: string,
  scope: { workspaceId: string } | { organizationId: string },
): Steps<WorkItemRecord | null> {
  if ((yield* readSettingSteps(q, hootWriteKey(itemId))) !== "hoot:work") return null;
  const { workStart, workspace } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        workspaceId: workStart.workspaceId,
        organizationId: workspace.linearOrganizationId,
      })
      .from(workStart)
      .innerJoin(workspace, eq(workspace.id, workStart.workspaceId))
      .where(eq(workStart.itemId, itemId)),
  );
  const inScope =
    row !== undefined &&
    ("workspaceId" in scope
      ? row.workspaceId === scope.workspaceId
      : row.organizationId === scope.organizationId);
  return inScope ? yield* getWorkItemSteps(q, itemId) : null;
}
