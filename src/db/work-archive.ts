import { storedRow } from "./stored-row";
import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { isTerminalWorkItemState, TERMINAL_WORK_ITEM_STATES, type WorkItemState } from "../core";
import type { Q, Steps } from "./db";
import type { WorkItemRecord } from "./items";
import { workspaceMemberSteps, workspaceMemberUsable } from "./workspace";

/* Invariant: Work that began in Paws, also once it has the tracker issue that was made for it. */
export function isNativeWorkItem(item: {
  pawsKey: string | null;
  issue: unknown | null;
  linearIssueId: string | null;
  sessionKey: string | null;
}): boolean {
  if (item.sessionKey !== null) return false;
  return item.pawsKey !== null || (item.issue === null && item.linearIssueId === null);
}

export function* itemHasOpenDecisionsSteps(q: Q, itemId: string): Steps<boolean> {
  const { question, linkAsk } = q.t;
  const asked = yield* q.one(
    q.orm
      .select({ id: question.id })
      .from(question)
      .where(
        and(
          eq(question.itemId, itemId),
          inArray(question.status, ["open", "queued"]),
          isNull(question.cancelledAt),
        ),
      )
      .limit(1),
  );
  if (asked !== undefined) return true;
  const decided = yield* q.one(
    q.orm
      .select({ id: linkAsk.questionId })
      .from(linkAsk)
      .where(and(eq(linkAsk.itemId, itemId), isNull(linkAsk.closedAt)))
      .limit(1),
  );
  return decided !== undefined;
}

export function* itemInUnfinishedGroupSteps(q: Q, itemId: string): Steps<boolean> {
  const { workItem } = q.t;
  let root = itemId;
  const ancestors = new Set([root]);
  for (;;) {
    const row = yield* q.one(
      q.orm.select({ parent: workItem.parentItemId }).from(workItem).where(eq(workItem.id, root)),
    );
    if (!row?.parent || ancestors.has(row.parent)) break;
    ancestors.add(row.parent);
    root = row.parent;
  }
  const seen = new Set([root]);
  const queue = [root];
  for (let index = 0; index < queue.length; index += 1) {
    const rows = yield* q.all(
      q.orm
        .select({ id: workItem.id, state: workItem.state })
        .from(workItem)
        .where(or(eq(workItem.id, queue[index]!), eq(workItem.parentItemId, queue[index]!))),
    );
    for (const row of rows) {
      if (!seen.has(row.id)) {
        seen.add(row.id);
        queue.push(row.id);
      }
      if (!isTerminalWorkItemState(storedRow(workItem, row, row.id, ["state"]).state)) return true;
    }
  }
  return false;
}

export type ArchiveEligibleItem = Pick<
  WorkItemRecord,
  "id" | "pawsKey" | "issue" | "linearIssueId" | "sessionKey" | "state"
>;

export type ArchiveEligibilityViewer = { workspaceId: string; userId: string };

/* Invariant: The native finished items the viewer may archive or restore right now, matching the archive command's checks: membership, starter or admin rights, no open decisions and no unfinished item in the item's group. Empty without a viewer or candidates. */
export function* archiveEligibleItemIdsSteps(
  q: Q,
  items: readonly ArchiveEligibleItem[],
  viewer: ArchiveEligibilityViewer | null,
): Steps<ReadonlySet<string>> {
  if (viewer === null) return new Set<string>();
  const candidates = items.filter(
    (item) => isNativeWorkItem(item) && isTerminalWorkItemState(item.state),
  );
  if (candidates.length === 0) return new Set<string>();
  const member = yield* workspaceMemberSteps(q, viewer.workspaceId, viewer.userId);
  if (!workspaceMemberUsable(member) || (member.role !== "admin" && member.role !== "member"))
    return new Set<string>();
  const ids = candidates.map((item) => item.id);
  const { workStart, workItem, question, linkAsk } = q.t;
  const starts = yield* q.all(
    q.orm
      .select({
        itemId: workStart.itemId,
        startedBy: workStart.startedBy,
        proposedBy: workStart.proposedBy,
      })
      .from(workStart)
      .where(inArray(workStart.itemId, ids)),
  );
  const starter = new Map(starts.map((row) => [row.itemId, row.startedBy ?? row.proposedBy]));
  const eligible = new Set(
    candidates
      .filter((item) => member.role === "admin" || starter.get(item.id) === viewer.userId)
      .map((item) => item.id),
  );
  if (eligible.size === 0) return eligible;
  for (const row of yield* q.all(
    q.orm
      .select({ itemId: question.itemId })
      .from(question)
      .where(
        and(
          inArray(question.itemId, [...eligible]),
          inArray(question.status, ["open", "queued"]),
          isNull(question.cancelledAt),
        ),
      ),
  ))
    eligible.delete(row.itemId);
  for (const row of yield* q.all(
    q.orm
      .select({ itemId: linkAsk.itemId })
      .from(linkAsk)
      .where(and(inArray(linkAsk.itemId, [...eligible]), isNull(linkAsk.closedAt))),
  ))
    eligible.delete(row.itemId);
  if (eligible.size === 0) return eligible;
  const parentOf = new Map<string, string | null>();
  const stateOf = new Map<string, WorkItemState>();
  const read = (rows: readonly { id: string; parent: string | null; state: WorkItemState }[]) => {
    for (const row of rows) {
      parentOf.set(row.id, row.parent);
      stateOf.set(row.id, storedRow(workItem, row, row.id, ["state"]).state);
    }
  };
  const columns = {
    id: workItem.id,
    parent: workItem.parentItemId,
    state: workItem.state,
  };
  const loaded = new Set<string>(eligible);
  read(
    yield* q.all(
      q.orm
        .select(columns)
        .from(workItem)
        .where(inArray(workItem.id, [...eligible])),
    ),
  );
  let pending = new Set<string>();
  for (const id of loaded) {
    const parent = parentOf.get(id);
    if (parent && !loaded.has(parent)) pending.add(parent);
  }
  while (pending.size > 0) {
    const batch = [...pending];
    for (const id of batch) loaded.add(id);
    const rows = yield* q.all(
      q.orm.select(columns).from(workItem).where(inArray(workItem.id, batch)),
    );
    read(rows);
    pending = new Set<string>();
    for (const id of batch) {
      const parent = parentOf.get(id);
      if (parent && !loaded.has(parent)) pending.add(parent);
    }
  }
  const rootOf = new Map<string, string>();
  const rootFor = (id: string): string => {
    const known = rootOf.get(id);
    if (known !== undefined) return known;
    let root = id;
    const seen = new Set([root]);
    for (;;) {
      const parent = parentOf.get(root);
      if (!parent || seen.has(parent)) break;
      seen.add(parent);
      root = parent;
    }
    for (const visited of seen) rootOf.set(visited, root);
    return root;
  };
  const roots = new Set<string>();
  for (const id of eligible) roots.add(rootFor(id));
  const unfinished = new Set<string>();
  for (const root of roots) {
    const state = stateOf.get(root);
    if (state !== undefined && !isTerminalWorkItemState(state)) unfinished.add(root);
  }
  const ownerOf = new Map<string, string>();
  let frontier: string[] = [];
  for (const root of roots) {
    ownerOf.set(root, root);
    if (!unfinished.has(root)) frontier.push(root);
  }
  const visited = new Set<string>(frontier);
  while (frontier.length > 0) {
    const rows = yield* q.all(
      q.orm.select(columns).from(workItem).where(inArray(workItem.parentItemId, frontier)),
    );
    const next: string[] = [];
    for (const row of rows) {
      const owner = row.parent === null ? undefined : ownerOf.get(row.parent);
      if (owner === undefined || visited.has(row.id)) continue;
      visited.add(row.id);
      ownerOf.set(row.id, owner);
      if (!isTerminalWorkItemState(storedRow(workItem, row, row.id, ["state"]).state)) {
        unfinished.add(owner);
        continue;
      }
      next.push(row.id);
    }
    frontier = next;
  }
  return new Set([...eligible].filter((id) => !unfinished.has(rootFor(id))));
}

export function* setWorkItemArchivedSteps(
  q: Q,
  input: { itemId: string; version: number; archived: boolean; now: number },
): Steps<number | null> {
  const { workItem } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(workItem)
      .set({
        archivedAt: input.archived ? input.now : null,
        version: sql`${workItem.version} + 1`,
      })
      .where(
        and(
          eq(workItem.id, input.itemId),
          eq(workItem.version, input.version),
          inArray(workItem.state, [...TERMINAL_WORK_ITEM_STATES]),
          input.archived ? isNull(workItem.archivedAt) : isNotNull(workItem.archivedAt),
        ),
      )
      .returning({ version: workItem.version }),
  );
  return rows[0]?.version ?? null;
}
