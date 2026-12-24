import { itemKeySql } from "./item-key";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { LINEAR_PROVIDER, type BlockerHold } from "../core";
import { type Q, type Db, type Steps } from "./db";
import { jsonText } from "./json-text";

/** A blocking relation between two Linear issues, as Linear reports it. */
export type TaskBlock = {
  blockerLinearIssueId: string;
  blockedLinearIssueId: string;
};

/**
 * Replaces the stored blockers of the given Linear issues with `edges`. Every edge's blocked
 * issue must be in `blockedLinearIssueIds`. Edges of other kinds are left alone.
 */
export function* saveTaskBlocksSteps(
  q: Q,
  blockedLinearIssueIds: readonly string[],
  edges: readonly TaskBlock[],
) {
  const { workDependency } = q.t;
  const allowed = new Set(blockedLinearIssueIds);
  for (const edge of edges) {
    if (!allowed.has(edge.blockedLinearIssueId)) {
      throw new Error(`blocked issue ${edge.blockedLinearIssueId} is outside the replaced set`);
    }
  }
  if (blockedLinearIssueIds.length > 0) {
    yield* q.exec(
      q.orm
        .delete(workDependency)
        .where(
          and(
            eq(workDependency.blockedKind, LINEAR_PROVIDER),
            eq(workDependency.blockerKind, LINEAR_PROVIDER),
            inArray(workDependency.blockedRef, [...blockedLinearIssueIds]),
          ),
        ),
    );
  }
  for (const edge of edges) {
    yield* q.exec(
      q.orm
        .insert(workDependency)
        .values({
          blockerKind: LINEAR_PROVIDER,
          blockerRef: edge.blockerLinearIssueId,
          blockedKind: LINEAR_PROVIDER,
          blockedRef: edge.blockedLinearIssueId,
        })
        .onConflictDoNothing(),
    );
  }
}

export async function saveTaskBlocks(
  store: Db,
  blockedLinearIssueIds: readonly string[],
  edges: readonly TaskBlock[],
): Promise<void> {
  await store.transaction((q) => saveTaskBlocksSteps(q, blockedLinearIssueIds, edges));
}

function linearEdge(q: Q) {
  const { workDependency } = q.t;
  return and(
    eq(workDependency.blockerKind, LINEAR_PROVIDER),
    eq(workDependency.blockedKind, LINEAR_PROVIDER),
  );
}

export function* listTaskBlockersSteps(q: Q, blockedLinearIssueId: string) {
  const { workDependency } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ blocker: workDependency.blockerRef })
      .from(workDependency)
      .where(and(linearEdge(q), eq(workDependency.blockedRef, blockedLinearIssueId)))
      .orderBy(asc(workDependency.blockerRef)),
  );
  return rows.map((row) => row.blocker);
}

export async function listTaskBlockers(store: Db, blockedLinearIssueId: string): Promise<string[]> {
  return store.run((q) => listTaskBlockersSteps(q, blockedLinearIssueId));
}

export function* listTaskBlockersForIssuesSteps(q: Q, blockedLinearIssueIds: readonly string[]) {
  const { workDependency } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ blocker: workDependency.blockerRef, blocked: workDependency.blockedRef })
      .from(workDependency)
      .where(and(linearEdge(q), inArray(workDependency.blockedRef, [...blockedLinearIssueIds])))
      .orderBy(asc(workDependency.blockedRef), asc(workDependency.blockerRef)),
  );
  const blockers = new Map<string, string[]>();
  for (const row of rows)
    blockers.set(row.blocked, [...(blockers.get(row.blocked) ?? []), row.blocker]);
  return blockers;
}

/**
 * Every stored edge, by the refs of its two ends: a Linear issue id for an edge from Linear, a
 * work item id for an edge between work items. The two kinds of id never collide.
 */
export function* listTaskBlocksSteps(q: Q) {
  const { workDependency } = q.t;
  return yield* q.all(
    q.orm
      .select({ blocker: workDependency.blockerRef, blocked: workDependency.blockedRef })
      .from(workDependency),
  );
}

export function* openTaskDependentsSteps(q: Q, delegationId: string, blockerLinearIssueId: string) {
  const { workDependency, workItem } = q.t;
  return yield* q.all(
    q.orm
      .select({ id: workItem.id, identifier: itemKeySql(workItem) })
      .from(workDependency)
      .innerJoin(
        workItem,
        and(
          eq(workItem.linearIssueId, workDependency.blockedRef),
          eq(workItem.delegationId, delegationId),
        ),
      )
      .where(
        and(
          linearEdge(q),
          eq(workDependency.blockerRef, blockerLinearIssueId),
          notInArray(workItem.state, ["merged", "completed", "cancelled"]),
        ),
      ),
  );
}

export function* landedTaskBlockersSteps(q: Q, delegationId: string, blockedLinearIssueId: string) {
  const { run, workDependency, workItem, workItemSpecification } = q.t;
  const candidate = alias(workItem, "candidate");
  const latest = q.orm
    .select({ id: candidate.id })
    .from(candidate)
    .where(
      and(
        eq(candidate.linearIssueId, workDependency.blockerRef),
        eq(candidate.delegationId, delegationId),
        ne(candidate.state, "cancelled"),
        notExists(
          q.orm
            .select({ one: sql`1` })
            .from(workItemSpecification)
            .where(
              and(
                eq(workItemSpecification.itemId, candidate.id),
                eq(workItemSpecification.present, 0),
              ),
            ),
        ),
      ),
    )
    .orderBy(desc(candidate.createdAt), desc(candidate.id))
    .limit(1);
  const rows = yield* q.all(
    q.orm
      .select({
        id: workItem.id,
        identifier: itemKeySql(workItem),
        checkpoint: jsonText(run.checkpoint),
      })
      .from(workDependency)
      .innerJoin(workItem, sql`${workItem.id} = (${latest})`)
      .leftJoin(run, eq(run.id, workItem.currentRunId))
      .where(
        and(
          linearEdge(q),
          eq(workDependency.blockedRef, blockedLinearIssueId),
          inArray(workItem.state, ["merged", "completed"]),
        ),
      )
      .orderBy(asc(workItem.position), asc(workItem.id)),
  );
  return rows.map((row) => ({ ...row, checkpoint: row.checkpoint as string | null }));
}

/** The kind of a dependency end that is a Paws work item. */
export const ITEM_DEPENDENCY = "item";

/**
 * One end of a dependency: a Paws work item (`kind` is {@link ITEM_DEPENDENCY}, `ref` the work
 * item id) or an outside issue (`kind` is its source, such as `linear`, `ref` the source's id).
 */
export type DependencyNode = { kind: string; ref: string };

/** A blocker, with what its label makes the dependent wait for and what met that. */
export type DependencyBlocker = DependencyNode & { hold?: BlockerHold; holdMet?: string | null };

/** The work items blocking `itemId` that have finished, for handing their results on. */
export function* landedItemBlockersSteps(q: Q, itemId: string) {
  const { run, workDependency, workItem } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        id: workItem.id,
        identifier: itemKeySql(workItem),
        checkpoint: jsonText(run.checkpoint),
      })
      .from(workDependency)
      .innerJoin(workItem, eq(workItem.id, workDependency.blockerRef))
      .leftJoin(run, eq(run.id, workItem.currentRunId))
      .where(
        and(
          eq(workDependency.blockedKind, ITEM_DEPENDENCY),
          eq(workDependency.blockedRef, itemId),
          eq(workDependency.blockerKind, ITEM_DEPENDENCY),
          inArray(workItem.state, ["merged", "completed"]),
        ),
      )
      .orderBy(asc(workItem.position), asc(workItem.id)),
  );
  return rows.map((row) => ({ ...row, checkpoint: row.checkpoint as string | null }));
}

/** Open work items that `itemId` blocks through an edge between work items. */
export function* openItemDependentsSteps(q: Q, itemId: string) {
  const { workDependency, workItem } = q.t;
  return yield* q.all(
    q.orm
      .select({ id: workItem.id, identifier: itemKeySql(workItem) })
      .from(workDependency)
      .innerJoin(workItem, eq(workItem.id, workDependency.blockedRef))
      .where(
        and(
          eq(workDependency.blockerKind, ITEM_DEPENDENCY),
          eq(workDependency.blockerRef, itemId),
          eq(workDependency.blockedKind, ITEM_DEPENDENCY),
          notInArray(workItem.state, ["merged", "completed", "cancelled"]),
        ),
      )
      .orderBy(asc(workItem.position), asc(workItem.id)),
  );
}

/**
 * The blockers recorded for a work item: edges whose blocked end is the item itself, or the
 * outside issue the item came from when the item came from a source other than Linear.
 */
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
        hold: workDependency.hold,
        holdMet: workDependency.holdMet,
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
  for (const { kind, ref, hold, holdMet } of rows) {
    const key = `${kind}\u0000${ref}`;
    if (!found.has(key) || (hold !== null && !found.get(key)!.hold))
      found.set(key, { kind, ref, ...(hold ? { hold: hold as BlockerHold, holdMet } : {}) });
  }
  return [...found.values()];
}

/** Serializes relationship edits in one workspace, so two edits cannot make a cycle together. */
export function* lockWorkRelationsSteps(q: Q, workspaceId: string) {
  const key = `work-relations:${workspaceId}`;
  yield* q.exec(
    q.orm
      .select({ lock: sql`pg_advisory_xact_lock(hashtextextended(${key}, 0))` })
      .from(sql`(SELECT 1) AS lock_scope`),
  );
}

/** Orders a start that waits for an outside issue against that issue's close. */
export function* lockIssueBlockerSteps(q: Q, blocker: DependencyNode) {
  yield* lockWorkRelationsSteps(q, `${blocker.kind}:${blocker.ref}`);
}

/**
 * Drops a closed outside issue from the blockers of the work items it holds, in one workspace
 * when given. Work with no blocker left can start. With `keepHeld`, an edge whose label waits for
 * a release or a deploy stays.
 */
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

/**
 * Replaces the blockers of work item `itemId` with `blockers`, which are work items or outside
 * issues. Refuses an edge to the item itself and any set that would close a cycle through edges
 * between work items. Edges a source keeps for the item's outside issue are left alone.
 */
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
  yield* q.exec(
    q.orm
      .delete(workDependency)
      .where(
        and(eq(workDependency.blockedKind, ITEM_DEPENDENCY), eq(workDependency.blockedRef, itemId)),
      ),
  );
  for (const blocker of unique.values())
    yield* q.exec(
      q.orm
        .insert(workDependency)
        .values({
          blockerKind: blocker.kind,
          blockerRef: blocker.ref,
          blockedKind: ITEM_DEPENDENCY,
          blockedRef: itemId,
          hold: blocker.hold ?? null,
          holdMet: (blocker.hold && blocker.holdMet) ?? null,
        })
        .onConflictDoNothing(),
    );
}

/** Whether `itemId` would wait on itself, directly or through others, if `blockerIds` blocked it. */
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

/**
 * Open work whose blockers its source keeps: held by a label, waiting for `blocker`, or waiting for
 * any issue of one install.
 */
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
          notInArray(workItem.state, ["merged", "completed", "cancelled"]),
        ),
      )
      .orderBy(asc(workItem.id)),
  );
}

/** Records what met a blocker's hold, while the blocker still has that hold. */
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
