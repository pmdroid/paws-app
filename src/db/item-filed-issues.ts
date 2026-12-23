import { and, asc, eq, inArray, notInArray } from "drizzle-orm";
import type { Q, Steps } from "./db";
import type { itemFiledIssue } from "./schema-pg";
import { ITEM_DEPENDENCY } from "./task-blocks";
import { workItemParentSteps } from "./work-groups";

/**
 * Follow-up work filed from a work item. `sourceKind` is {@link ITEM_DEPENDENCY} (`item`) for a
 * work item in Paws, with its id as `sourceRef`, or a source such as `linear`, with its issue id.
 */
export type ItemFiledIssue = typeof itemFiledIssue.$inferSelect;

export const MANAGED_KINDS = ["managed-parent", "managed-blocker"] as const;

export function* recordItemFiledIssueSteps(q: Q, row: ItemFiledIssue): Steps<void> {
  yield* q.exec(q.orm.insert(q.t.itemFiledIssue).values(row).onConflictDoNothing());
}

export function* itemFiledIssuesSteps(q: Q, itemId: string): Steps<ItemFiledIssue[]> {
  const table = q.t.itemFiledIssue;
  return yield* q.all(
    q.orm
      .select()
      .from(table)
      .where(and(eq(table.itemId, itemId), notInArray(table.sourceKind, [...MANAGED_KINDS])))
      .orderBy(asc(table.filedAt), asc(table.identifier)),
  );
}

/** The records of every work item that filed the follow-up `sourceRef` in `sourceKind`. */
export function* filedIssueOriginsSteps(
  q: Q,
  sourceKind: string,
  sourceRef: string,
): Steps<ItemFiledIssue[]> {
  const table = q.t.itemFiledIssue;
  return yield* q.all(
    q.orm
      .select()
      .from(table)
      .where(and(eq(table.sourceKind, sourceKind), eq(table.sourceRef, sourceRef)))
      .orderBy(asc(table.filedAt), asc(table.itemId)),
  );
}

export function* managedRelationsSteps(q: Q, itemId: string) {
  const table = q.t.itemFiledIssue;
  const rows = yield* q.all(
    q.orm
      .select({ kind: table.sourceKind, ref: table.sourceRef })
      .from(table)
      .where(and(eq(table.itemId, itemId), inArray(table.sourceKind, [...MANAGED_KINDS]))),
  );
  const parent = rows.find((row) => row.kind === "managed-parent")?.ref ?? null;
  const ref = rows.find((row) => row.kind === "managed-blocker")?.ref;
  if (parent !== null || ref) return { parent, blockers: new Set(ref ? ref.split(",") : []) };
  return (yield* legacyPlanRelationsSteps(q, itemId)) ?? { parent: null, blockers: new Set() };
}

/** Relations saved before managed markers existed, identified by the plan proposal that filed them. */
function* legacyPlanRelationsSteps(q: Q, itemId: string) {
  const { itemFiledIssue, planProposal, workStart } = q.t;
  const start = yield* q.one(
    q.orm
      .select({ key: workStart.idempotencyKey, workspaceId: workStart.workspaceId })
      .from(workStart)
      .where(eq(workStart.itemId, itemId)),
  );
  if (!start) return null;
  const match = /^plan:([^:]+):([1-9]\d*)$/.exec(start.key);
  if (!match)
    return start.key.startsWith("plan") ? yield* inferredPlanRelationsSteps(q, itemId) : null;
  const questionId = match[1]!;
  const index = Number(match[2]) - 1;
  const proposal = yield* q.one(
    q.orm
      .select({ itemId: planProposal.itemId, drafts: planProposal.drafts })
      .from(planProposal)
      .where(eq(planProposal.questionId, questionId)),
  );
  if (!proposal || !Array.isArray(proposal.drafts))
    return yield* inferredPlanRelationsSteps(q, itemId);
  const filed = yield* q.one(
    q.orm
      .select({ sourceRef: itemFiledIssue.sourceRef })
      .from(itemFiledIssue)
      .where(
        and(
          eq(itemFiledIssue.itemId, proposal.itemId),
          eq(itemFiledIssue.sourceKind, ITEM_DEPENDENCY),
          eq(itemFiledIssue.sourceRef, itemId),
        ),
      ),
  );
  if (!filed) return null;
  const drafts = proposal.drafts as { blockedBy?: unknown }[];
  const keys = drafts.map((_, at) => `plan:${questionId}:${at + 1}`);
  const starts = yield* q.all(
    q.orm
      .select({ itemId: workStart.itemId, key: workStart.idempotencyKey })
      .from(workStart)
      .where(
        and(eq(workStart.workspaceId, start.workspaceId), inArray(workStart.idempotencyKey, keys)),
      ),
  );
  const itemAt = new Map<number, string>();
  for (const row of starts) {
    const at = /:(\d+)$/.exec(row.key);
    if (at) itemAt.set(Number(at[1]) - 1, row.itemId);
  }
  const blockers = new Set<string>();
  const blockedBy = drafts[index]?.blockedBy;
  if (Array.isArray(blockedBy))
    for (const earlier of blockedBy)
      if (typeof earlier === "number" && Number.isInteger(earlier)) {
        const id = itemAt.get(earlier);
        if (id) blockers.add(id);
      }
  const currentParent = yield* workItemParentSteps(q, itemId);
  return {
    parent: currentParent?.id === proposal.itemId ? proposal.itemId : null,
    blockers,
  };
}

/** A plan-prefixed follow-up without its proposal, as older local plans could be saved. */
function* inferredPlanRelationsSteps(q: Q, itemId: string) {
  const { workStart } = q.t;
  const currentParent = yield* workItemParentSteps(q, itemId);
  let managedParent: string | null = null;
  const blockers = new Set<string>();
  for (const origin of yield* filedIssueOriginsSteps(q, ITEM_DEPENDENCY, itemId)) {
    if (currentParent?.id === origin.itemId) managedParent = origin.itemId;
    const siblings = (yield* itemFiledIssuesSteps(q, origin.itemId)).filter(
      (row) => row.sourceKind === ITEM_DEPENDENCY && row.sourceRef !== itemId,
    );
    if (siblings.length === 0) continue;
    const starts = yield* q.all(
      q.orm
        .select({ itemId: workStart.itemId, key: workStart.idempotencyKey })
        .from(workStart)
        .where(
          inArray(
            workStart.itemId,
            siblings.map((row) => row.sourceRef),
          ),
        ),
    );
    for (const sibling of starts) if (sibling.key.startsWith("plan")) blockers.add(sibling.itemId);
  }
  return { parent: managedParent, blockers };
}
