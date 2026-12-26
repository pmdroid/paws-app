import { and, desc, eq, isNotNull, like, lt, or } from "drizzle-orm";
import { LINEAR_PROVIDER } from "../core";
import { type Db, type Q, type Steps } from "./db";
import { markPersonMergeSteps, hootWriteKey, MERGE_ONLY } from "./person-merge";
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

// Invariant: Reservations also mark earlier Linear issues as review-only. Never prune them with connection grants.
export function wasHootIssue(store: Db, id: string) {
  return store.run(function* (q) {
    const mark = yield* readSettingSteps(q, hootWriteKey(id));
    return mark !== null && mark !== MERGE_ONLY;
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
  yield* markPersonMergeSteps(q, itemId, "hoot", now, "hoot:work");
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
