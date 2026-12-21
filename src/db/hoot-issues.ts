import { and, desc, eq, like, lt } from "drizzle-orm";
import { type Db, type Q, type Steps } from "./db";
import { readSettingSteps } from "./settings";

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

export function* replaceHootGrantSteps(
  q: Q,
  id: string,
  previous: unknown,
  next: unknown,
): Steps<boolean> {
  const { setting } = q.t;
  const row = yield* q.one(
    q.orm
      .update(setting)
      .set({ value: JSON.stringify(next) })
      .where(
        and(eq(setting.key, authKey("grant", id)), eq(setting.value, JSON.stringify(previous))),
      )
      .returning({ key: setting.key }),
  );
  return row !== undefined;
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

/** Reserve the deterministic Linear issue ID before the write. This is also the
 * permanent review-only provenance, so never prune it with connection grants. */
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

/** Persist derived review-only IDs before a split can delegate them upstream. */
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

/** The originating Hoot issue and its Paws rows share review-only provenance. */
export function* hootReviewOnlySteps(
  q: Q,
  item: { linearIssueId: string | null; sessionKey: string | null },
): Steps<boolean> {
  const { issueSplit, issueSplitPart, linearSession, parentDelegationIssue, parentDelegation } =
    q.t;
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
  const seen = new Set<string>();
  while (issues.length > 0) {
    const id = issues.pop()!;
    if (seen.has(id)) continue;
    if (seen.size >= 32) return true; // An unbounded ancestry must not permit an automatic merge.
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

/** Minimal Hoot projection, scoped to the live issue's verified Linear installation. */
export async function hootItemState(
  store: Db,
  scope: { organizationId: string; teamId: string; projectId: string; id: string },
) {
  return store.run(function* (q) {
    const { linearSession, workItem } = q.t;
    const row = yield* q.one(
      q.orm
        .select({ state: workItem.state })
        .from(workItem)
        .innerJoin(linearSession, eq(linearSession.sessionId, workItem.sessionKey))
        .where(
          and(
            eq(workItem.linearIssueId, scope.id),
            eq(workItem.linearProjectId, scope.projectId),
            eq(linearSession.organizationId, scope.organizationId),
            eq(linearSession.teamId, scope.teamId),
          ),
        )
        .orderBy(desc(workItem.createdAt), desc(workItem.id))
        .limit(1),
    );
    return row?.state ?? null;
  });
}
