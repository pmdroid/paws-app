import { isAtSql } from "./work-at";
import { not, and, asc, eq, isNull } from "drizzle-orm";
import { isAt, isLocalRepository, repositoryIdOf, type LocalRepositoryId } from "../core";
import type { Q, Steps } from "./db";
import { getWorkItemSteps, type WorkItemRecord } from "./items";
import { getWorkItemRepositorySteps } from "./repositories";
import { auditWorkspaceAccessSteps } from "./workspace";
import { requireWorkspaceAdminSteps } from "./workspace-auth";

export type LocalAcceptanceRow = {
  itemId: string;
  repositoryId: LocalRepositoryId;
  branch: string;
  baseSha: string;
  headSha: string;
  acceptedBy: string;
  requestedAt: number;
  acceptedAt: number | null;
};

// Invariant: A finished change that its owner can take: these commits passed the final checks.
export type FinishedLocalChange = {
  item: WorkItemRecord;
  repositoryId: LocalRepositoryId;
  baseSha: string;
  headSha: string;
};

export function* finishedLocalChangeSteps(
  q: Q,
  itemId: string,
  lock = false,
): Steps<FinishedLocalChange | null> {
  const item = yield* getWorkItemSteps(q, itemId, lock);
  if (!item || !isAt(item, "finished") || item.delivery !== "local_branch") return null;
  const binding = yield* getWorkItemRepositorySteps(q, itemId);
  const repositoryId = binding && repositoryIdOf(binding);
  const { acceptedHead: headSha } = item;
  const baseSha = item.checkpoint?.baseSha;
  if (!repositoryId || !isLocalRepository(repositoryId) || !headSha || !baseSha) return null;
  return { item, repositoryId, baseSha, headSha };
}

export function* localAcceptanceSteps(q: Q, itemId: string): Steps<LocalAcceptanceRow | null> {
  const t = q.t.localAcceptance;
  return (yield* q.one(q.orm.select().from(t).where(eq(t.itemId, itemId)))) ?? null;
}

export function* openLocalAcceptancesSteps(q: Q): Steps<LocalAcceptanceRow[]> {
  const t = q.t.localAcceptance;
  return yield* q.all(
    q.orm.select().from(t).where(isNull(t.acceptedAt)).orderBy(asc(t.requestedAt), asc(t.itemId)),
  );
}

/* Invariant: False when the change isn't the finished one any more, or a decision on it is already
 * saved.
 */
export function* beginLocalAcceptanceSteps(
  q: Q,
  workspaceId: string,
  row: Omit<LocalAcceptanceRow, "acceptedAt">,
): Steps<boolean> {
  yield* requireWorkspaceAdminSteps(q, workspaceId, row.acceptedBy);
  const change = yield* finishedLocalChangeSteps(q, row.itemId, true);
  if (
    change?.repositoryId !== row.repositoryId ||
    change.baseSha !== row.baseSha ||
    change.headSha !== row.headSha
  )
    return false;
  const t = q.t.localAcceptance;
  const stored = yield* q.all(
    q.orm.insert(t).values(row).onConflictDoNothing().returning({ itemId: t.itemId }),
  );
  return stored.length > 0;
}

function* previousItemSteps(q: Q, itemId: string): Steps<string | null> {
  const t = q.t.itemContinuation;
  const found = yield* q.one(
    q.orm.select({ id: t.previousItemId }).from(t).where(eq(t.itemId, itemId)),
  );
  return found?.id ?? null;
}

// Invariant: The work that the owner asked for on top of this change.
export function* moreWorkSteps(q: Q, itemId: string): Steps<{ key: string; title: string } | null> {
  const { itemContinuation: t, workItem } = q.t;
  const found = yield* q.one(
    q.orm
      .select({ id: workItem.id })
      .from(t)
      .innerJoin(workItem, eq(workItem.id, t.itemId))
      .where(and(eq(t.previousItemId, itemId), not(isAtSql(q, workItem, "cancelled")))),
  );
  const item = found && (yield* getWorkItemSteps(q, found.id));
  return item ? { key: item.key, title: item.title } : null;
}

/* Invariant: The receipt and the item's delivered commit are stored together, and from then on work
 * that waits for the item may start. The branch is in the folder by now, so this never refuses.
 */
export function* finishLocalAcceptanceSteps(
  q: Q,
  workspaceId: string,
  row: Omit<LocalAcceptanceRow, "acceptedAt">,
  now: number,
): Steps<void> {
  const { localAcceptance: t, workItem } = q.t;
  const receipt = { branch: row.branch, acceptedBy: row.acceptedBy, acceptedAt: now };
  const stored = yield* q.all(
    q.orm
      .insert(t)
      .values({ ...row, acceptedAt: now })
      .onConflictDoUpdate({ target: t.itemId, set: receipt, setWhere: isNull(t.acceptedAt) })
      .returning({ itemId: t.itemId }),
  );
  if (stored.length === 0) return;
  yield* q.exec(
    q.orm.update(workItem).set({ deliveredHead: row.headSha }).where(eq(workItem.id, row.itemId)),
  );
  // Why: A change that more work went on from is in this commit too, and other work can wait for it.
  let from = yield* previousItemSteps(q, row.itemId);
  while (from !== null) {
    yield* q.exec(
      q.orm
        .update(workItem)
        .set({ deliveredHead: row.headSha })
        .where(
          and(
            ...[eq(workItem.id, from), isAtSql(q, workItem, "finished")],
            ...[eq(workItem.delivery, "local_branch"), isNull(workItem.deliveredHead)],
          ),
        ),
    );
    from = yield* previousItemSteps(q, from);
  }
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId,
    userId: row.acceptedBy,
    action: "local_change.accepted",
    subject: row.itemId,
    now,
  });
}

// Invariant: Only a decision that wrote nothing to the folder.
export function* dropLocalAcceptanceSteps(q: Q, itemId: string): Steps<void> {
  const t = q.t.localAcceptance;
  yield* q.exec(q.orm.delete(t).where(and(eq(t.itemId, itemId), isNull(t.acceptedAt))));
}
