import { isAtSql } from "./work-at";
import { and, asc, eq, inArray, isNotNull, isNull, not, or, sql } from "drizzle-orm";
import { OVER, type BlockerHold } from "../core";
import { type Q, type Steps } from "./db";

/* Why: The blockers of each given end, by its ref: a tracker issue id or a work item id. */
export function* listTaskBlockersOfSteps(q: Q, blockedRefs: readonly string[]) {
  const { workDependency } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ blocker: workDependency.blockerRef, blocked: workDependency.blockedRef })
      .from(workDependency)
      .where(
        and(
          isNull(workDependency.releasedAt),
          inArray(workDependency.blockedRef, [...blockedRefs]),
        ),
      )
      .orderBy(asc(workDependency.blockedRef), asc(workDependency.blockerRef)),
  );
  const blockers = new Map<string, string[]>();
  for (const row of rows)
    blockers.set(row.blocked, [...(blockers.get(row.blocked) ?? []), row.blocker]);
  return blockers;
}

/* Invariant: Every stored edge, by the refs of its two ends: a tracker issue id for an edge from the tracker, a work item id for an edge between work items. The two kinds of id never collide. */
export function* listTaskBlocksSteps(q: Q) {
  const { workDependency } = q.t;
  return yield* q.all(
    q.orm
      .select({ blocker: workDependency.blockerRef, blocked: workDependency.blockedRef })
      .from(workDependency)
      .where(isNull(workDependency.releasedAt)),
  );
}

export const ITEM_DEPENDENCY = "item";

export type DependencyNode = { kind: string; ref: string };

export type DependencyBlocker = DependencyNode & {
  key?: string;
  hold?: BlockerHold;
  holdMet?: string | null;
  releasedAt?: number;
};

export function* listItemBlockerNodesSteps(
  q: Q,
  item: { id: string; issue?: DependencyNode | null },
) {
  const { workDependency } = q.t;
  const own = and(
    eq(workDependency.blockedKind, ITEM_DEPENDENCY),
    eq(workDependency.blockedRef, item.id),
  );
  const rows = yield* q.all(
    q.orm
      .select({
        kind: workDependency.blockerKind,
        ref: workDependency.blockerRef,
        key: workDependency.blockerKey,
        hold: workDependency.hold,
        holdMet: workDependency.holdMet,
        releasedAt: workDependency.releasedAt,
      })
      .from(workDependency)
      .where(
        item.issue
          ? or(
              own,
              and(
                eq(workDependency.blockedKind, item.issue.kind),
                eq(workDependency.blockedRef, item.issue.ref),
              ),
            )
          : own,
      )
      .orderBy(asc(workDependency.blockerKind), asc(workDependency.blockerRef)),
  );
  const found = new Map<string, DependencyBlocker>();
  for (const { kind, ref, key, hold, holdMet, releasedAt } of rows) {
    const id = `${kind}\u0000${ref}`;
    const known = found.get(id);
    const blockerKey = key ?? known?.key;
    if (!known || (hold !== null && !known.hold))
      found.set(id, {
        kind,
        ref,
        ...(blockerKey ? { key: blockerKey } : {}),
        ...(releasedAt === null ? {} : { releasedAt }),
        ...(hold ? { hold: hold as BlockerHold, holdMet } : {}),
      });
    else if (blockerKey) known.key ??= blockerKey;
  }
  return [...found.values()];
}

/* Invariant: Serializes relationship edits in one workspace, so two edits cannot make a cycle together. */
export function* lockWorkRelationsSteps(q: Q, workspaceId: string) {
  const key = `work-relations:${workspaceId}`;
  yield* q.exec(
    q.orm
      .select({ lock: sql`pg_advisory_xact_lock(hashtextextended(${key}, 0))` })
      .from(sql`(SELECT 1) AS lock_scope`),
  );
}

export function* lockIssueBlockerSteps(q: Q, blocker: DependencyNode) {
  yield* lockWorkRelationsSteps(q, `${blocker.kind}:${blocker.ref}`);
}

export function* releaseClosedIssueBlockerSteps(
  q: Q,
  blocker: DependencyNode,
  workspaceId: string | null,
  keepHeld = false,
) {
  const { workDependency, workStart } = q.t;
  yield* lockIssueBlockerSteps(q, blocker);
  yield* q.exec(
    q.orm
      .delete(workDependency)
      .where(
        and(
          eq(workDependency.blockerKind, blocker.kind),
          eq(workDependency.blockerRef, blocker.ref),
          eq(workDependency.blockedKind, ITEM_DEPENDENCY),
          keepHeld ? isNull(workDependency.hold) : undefined,
          workspaceId === null
            ? undefined
            : inArray(
                workDependency.blockedRef,
                q.orm
                  .select({ id: workStart.itemId })
                  .from(workStart)
                  .where(eq(workStart.workspaceId, workspaceId)),
              ),
        ),
      ),
  );
}

/* Why: Replaces the blockers of work item `itemId` with `blockers`, which are work items or outside issues. Refuses an edge to the item itself and any set that would close a cycle through edges between work items. Edges a source keeps for the item's outside issue are left alone. */
export function* saveItemDependenciesSteps(
  q: Q,
  itemId: string,
  blockers: readonly DependencyBlocker[],
) {
  const { workDependency, workItem } = q.t;
  const unique = new Map<string, DependencyBlocker>();
  for (const blocker of blockers) {
    if (!/^[a-z][a-z0-9_-]*$/.test(blocker.kind) || !blocker.ref)
      throw new Error("A dependency needs a kind and a ref");
    if (blocker.kind === ITEM_DEPENDENCY && blocker.ref === itemId)
      throw new Error("A work item cannot block itself");
    unique.set(`${blocker.kind}\u0000${blocker.ref}`, blocker);
  }
  const items = [...unique.values()].filter((node) => node.kind === ITEM_DEPENDENCY);
  const ids = [itemId, ...items.map((node) => node.ref)];
  const found = yield* q.all(
    q.orm
      .select({ id: workItem.id })
      .from(workItem)
      .where(inArray(workItem.id, [...new Set(ids)])),
  );
  if (found.length !== new Set(ids).size)
    throw new Error("A dependency names an unknown work item");
  const blockerIds = items.map((node) => node.ref);
  if (yield* itemDependencyCycleSteps(q, itemId, blockerIds))
    throw new Error("These dependencies would make a cycle");
  const retained = or(
    ...[...unique.values()].map(({ kind, ref }) =>
      and(eq(workDependency.blockerKind, kind), eq(workDependency.blockerRef, ref)),
    ),
  );
  yield* q.exec(
    q.orm
      .delete(workDependency)
      .where(
        and(
          eq(workDependency.blockedKind, ITEM_DEPENDENCY),
          eq(workDependency.blockedRef, itemId),
          retained ? not(retained) : undefined,
        ),
      ),
  );
  for (const blocker of unique.values()) {
    const values = {
      hold: blocker.hold ?? null,
      holdMet: (blocker.hold && blocker.holdMet) ?? null,
      ...(blocker.key ? { blockerKey: blocker.key } : {}),
    };
    yield* q.exec(
      q.orm
        .insert(workDependency)
        .values({
          blockerKind: blocker.kind,
          blockerRef: blocker.ref,
          blockedKind: ITEM_DEPENDENCY,
          blockedRef: itemId,
          ...values,
        })
        .onConflictDoUpdate({
          target: [
            workDependency.blockedRef,
            workDependency.blockedKind,
            workDependency.blockerRef,
            workDependency.blockerKind,
          ],
          set: values,
        }),
    );
  }
}

export function* releaseDependencySteps(
  q: Q,
  itemId: string,
  blocker: DependencyNode,
  now: number,
) {
  const d = q.t.workDependency;
  yield* q.exec(
    q.orm
      .update(d)
      .set({ releasedAt: now })
      .where(
        and(
          eq(d.blockedKind, ITEM_DEPENDENCY),
          eq(d.blockedRef, itemId),
          eq(d.blockerKind, blocker.kind),
          eq(d.blockerRef, blocker.ref),
          isNull(d.releasedAt),
        ),
      ),
  );
}

/* Why: Whether `itemId` would wait on itself, directly or through others, if `blockerIds` blocked it. */
export function* itemDependencyCycleSteps(
  q: Q,
  itemId: string,
  blockerIds: readonly string[],
): Steps<boolean> {
  const { workDependency } = q.t;
  const seen = new Set<string>();
  let frontier = [...new Set(blockerIds)];
  while (frontier.length > 0) {
    if (frontier.includes(itemId)) return true;
    for (const id of frontier) seen.add(id);
    const rows = yield* q.all(
      q.orm
        .select({ blocker: workDependency.blockerRef })
        .from(workDependency)
        .where(
          and(
            eq(workDependency.blockedKind, ITEM_DEPENDENCY),
            inArray(workDependency.blockedRef, frontier),
            eq(workDependency.blockerKind, ITEM_DEPENDENCY),
          ),
        ),
    );
    frontier = [...new Set(rows.map((row) => row.blocker))].filter((id) => !seen.has(id));
  }
  return false;
}

export function* sourceBlockedWorkSteps(
  q: Q,
  blocker: DependencyNode | { waitingIn: string } | null,
) {
  const { workDependency, workItem } = q.t;
  return yield* q.all(
    q.orm
      .selectDistinct({
        itemId: workItem.id,
        instance: sql<string>`${workItem.issueInstance}`,
        provider: workDependency.blockerKind,
        externalId: sql<string>`${workItem.issueExternalId}`,
      })
      .from(workDependency)
      .innerJoin(
        workItem,
        and(
          eq(workItem.id, workDependency.blockedRef),
          eq(workItem.issueProvider, workDependency.blockerKind),
        ),
      )
      .where(
        and(
          eq(workDependency.blockedKind, ITEM_DEPENDENCY),
          blocker && "waitingIn" in blocker
            ? eq(workItem.issueInstance, blocker.waitingIn)
            : blocker
              ? and(
                  eq(workDependency.blockerKind, blocker.kind),
                  eq(workDependency.blockerRef, blocker.ref),
                )
              : isNotNull(workDependency.hold),
          isNotNull(workItem.issueInstance),
          isNotNull(workItem.issueExternalId),
          not(isAtSql(q, workItem, ...OVER)),
        ),
      )
      .orderBy(asc(workItem.id)),
  );
}

export function* meetBlockerHoldSteps(
  q: Q,
  itemId: string,
  blocker: DependencyNode & { hold: BlockerHold },
  met: string,
) {
  const { workDependency } = q.t;
  yield* q.exec(
    q.orm
      .update(workDependency)
      .set({ holdMet: met })
      .where(
        and(
          eq(workDependency.blockedKind, ITEM_DEPENDENCY),
          eq(workDependency.blockedRef, itemId),
          eq(workDependency.blockerKind, blocker.kind),
          eq(workDependency.blockerRef, blocker.ref),
          eq(workDependency.hold, blocker.hold),
        ),
      ),
  );
}
