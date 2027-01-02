import { IN_FLIGHT_ITEM_STATES, isTerminalWorkItemState, type WorkItemState } from "../core";
import {
  auditWorkspaceAccessSteps,
  bumpWorkRelationsVersionSteps,
  getWorkItemSteps,
  ITEM_DEPENDENCY,
  itemDependencyCycleSteps,
  itemVisibleWith,
  followUpAccessibleSteps,
  keyedWorkItemsSteps,
  listDependencyBlockerItemsSteps,
  listItemBlockerNodesSteps,
  lockWorkRelationsSteps,
  openFlowSteps,
  managedRelationsSteps,
  saveItemDependenciesSteps,
  setWorkGroupParentSteps,
  workItemParentSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  workStartSteps,
  type KeyedWorkItem,
  type Q,
  type Steps,
} from "../db";
import { leaveFlowSteps } from "../issue-flows";
import { blockingIssuesSteps } from "./readiness";

const ACTIVE_STATES: ReadonlySet<WorkItemState> = new Set([...IN_FLIGHT_ITEM_STATES, "planning"]);
const itemRefs = (ids: readonly string[]) => ids.map((ref) => ({ kind: ITEM_DEPENDENCY, ref }));

export const MAX_WORK_DEPENDENCIES = 20;

export type WorkDependenciesRefusal =
  | "not_found"
  | "work_finished"
  | "dependency_cycle"
  | "too_many_dependencies"
  | "managed_relation";

export type SetWorkDependenciesInput = {
  workspaceId: string;
  userId: string;
  repositories: readonly string[];
  key: string;
  dependsOn: readonly string[];
};

export type SetWorkDependenciesResult =
  | { ok: true; itemId: string; blockers: { key: string; state: WorkItemState }[] }
  | { ok: false; reason: WorkDependenciesRefusal };

export function* setWorkDependenciesSteps(
  q: Q,
  input: SetWorkDependenciesInput,
): Steps<SetWorkDependenciesResult> {
  const wanted = [...new Set(input.dependsOn)];
  if (wanted.length > MAX_WORK_DEPENDENCIES) return { ok: false, reason: "too_many_dependencies" };
  yield* lockWorkRelationsSteps(q, input.workspaceId);
  const readable = new Set(input.repositories.map((name) => name.toLowerCase()));
  const visible = (item: KeyedWorkItem | undefined): item is KeyedWorkItem =>
    item !== undefined && item.repository !== null && readable.has(item.repository);
  const found = yield* keyedWorkItemsSteps(q, input.workspaceId, [input.key, ...wanted]);
  for (const item of found.values())
    if (!(yield* followUpAccessibleSteps(q, item.itemId, input)))
      return { ok: false, reason: "not_found" };
  const target = found.get(input.key);
  if (!visible(target) || (target.startedBy ?? target.proposedBy) !== input.userId)
    return { ok: false, reason: "not_found" };
  if (!native(target)) return { ok: false, reason: "managed_relation" };
  if (isTerminalWorkItemState(target.state)) return { ok: false, reason: "work_finished" };
  if (wanted.includes(input.key)) return { ok: false, reason: "dependency_cycle" };
  const blockers = wanted.map((key) => found.get(key));
  if (!blockers.every(visible)) return { ok: false, reason: "not_found" };
  const ids = blockers.map((blocker) => blocker.itemId);
  const existing = yield* listItemBlockerNodesSteps(q, { id: target.itemId });
  const managed = yield* managedRelationsSteps(q, target.itemId);
  if (
    existing.some(
      (node) =>
        node.kind !== ITEM_DEPENDENCY ||
        (managed.blockers.has(node.ref) && !ids.includes(node.ref)),
    )
  )
    return { ok: false, reason: "managed_relation" };
  const unchanged =
    existing.length === ids.length &&
    existing.every((node) => node.kind === ITEM_DEPENDENCY && ids.includes(node.ref));
  if (!unchanged) {
    if (yield* itemDependencyCycleSteps(q, target.itemId, ids))
      return { ok: false, reason: "dependency_cycle" };
    yield* saveItemDependenciesSteps(
      q,
      target.itemId,
      ids.map((ref) => ({ kind: ITEM_DEPENDENCY, ref })),
    );
    yield* bumpWorkRelationsVersionSteps(q, target.itemId);
  }
  return {
    ok: true,
    itemId: target.itemId,
    blockers: blockers.map(({ key, state }) => ({ key, state })),
  };
}

export type WorkRelationsRefusal =
  | WorkDependenciesRefusal
  | "actor"
  | "parent_cycle"
  | "stale_version"
  | "unsafe_change";
export type SetWorkRelationsInput = {
  workspaceId: string;
  userId: string;
  sessionIds: readonly string[];
  key: string;
  version: number;
  dependsOn: readonly string[];
  parentKey: string | null;
  now: number;
};
export type SetWorkRelationsResult =
  | {
      ok: true;
      key: string;
      version: number;
      dependsOn: string[];
      parentKey: string | null;
      readiness: "ready" | "blocked";
      blocking: string[];
    }
  | { ok: false; reason: WorkRelationsRefusal };

const visibleWith = (
  item: Pick<KeyedWorkItem, "itemId" | "sessionKey"> | undefined,
  sessionIds: readonly string[],
) =>
  item !== undefined &&
  itemVisibleWith({ id: item.itemId, sessionKey: item.sessionKey }, sessionIds);

const native = (item: Pick<KeyedWorkItem, "linearIssueId" | "issueProvider">) =>
  item.linearIssueId === null && item.issueProvider === null;

function* workWaitsSteps(q: Q, itemId: string): Steps<boolean> {
  const item = yield* getWorkItemSteps(q, itemId);
  return item?.state === "proposed" && (yield* openFlowSteps(q, itemId)) !== null;
}

function* relationsResultSteps(q: Q, input: SetWorkRelationsInput): Steps<SetWorkRelationsResult> {
  const wantedKeys = [...new Set(input.dependsOn)];
  const keys = [input.key, ...wantedKeys, ...(input.parentKey === null ? [] : [input.parentKey])];
  yield* lockWorkRelationsSteps(q, input.workspaceId);
  let found = yield* keyedWorkItemsSteps(q, input.workspaceId, keys);
  const initial = found.get(input.key);
  if (!visibleWith(initial, input.sessionIds)) return { ok: false, reason: "not_found" };
  const targetId = initial!.itemId;
  const start = yield* workStartSteps(q, targetId, true);
  const item = yield* getWorkItemSteps(q, targetId, true);
  if (!start || !item || !itemVisibleWith(item, input.sessionIds))
    return { ok: false, reason: "not_found" };
  const member = yield* workspaceMemberSteps(q, input.workspaceId, input.userId);
  const role: string | null = member?.role ?? null;
  if (!workspaceMemberUsable(member) || (role !== "admin" && role !== "member"))
    return { ok: false, reason: "actor" };
  if (start.startedBy !== input.userId && start.proposedBy !== input.userId)
    return { ok: false, reason: "not_found" };
  if (item.issue !== null || item.linearIssueId !== null)
    return { ok: false, reason: "managed_relation" };
  if (start.version !== input.version) return { ok: false, reason: "stale_version" };
  if (isTerminalWorkItemState(item.state)) return { ok: false, reason: "work_finished" };
  if (ACTIVE_STATES.has(item.state)) return { ok: false, reason: "unsafe_change" };
  if (wantedKeys.length > MAX_WORK_DEPENDENCIES)
    return { ok: false, reason: "too_many_dependencies" };

  const nodes = yield* listItemBlockerNodesSteps(q, { id: targetId });
  if (nodes.some((node) => node.kind !== ITEM_DEPENDENCY))
    return { ok: false, reason: "managed_relation" };
  const existingItemsById = yield* listDependencyBlockerItemsSteps(q, nodes);
  const existingItems = [...existingItemsById.values()].flatMap((items) => items.slice(-1));
  const managed = yield* managedRelationsSteps(q, targetId);
  const currentParent = yield* workItemParentSteps(q, targetId);

  const allKeys = [...keys, ...existingItems.map(({ key }) => key)];
  found = yield* keyedWorkItemsSteps(q, input.workspaceId, [...new Set(allKeys)]);
  const blockers: KeyedWorkItem[] = [];
  for (const key of wantedKeys) {
    const blocker = found.get(key);
    if (!visibleWith(blocker, input.sessionIds)) return { ok: false, reason: "not_found" };
    if (!native(blocker!)) return { ok: false, reason: "managed_relation" };
    blockers.push(blocker!);
  }
  const wantedIds = blockers.map((blocker) => blocker.itemId);
  for (const existing of existingItems) {
    if (wantedIds.includes(existing.id)) continue;
    if (managed.blockers.has(existing.id)) return { ok: false, reason: "managed_relation" };
    const blocker = found.get(existing.key);
    if (!visibleWith(blocker, input.sessionIds) || !native(blocker!))
      return { ok: false, reason: "managed_relation" };
  }
  let parentId: string | null = null;
  let parentKey: string | null = null;
  if (input.parentKey !== null) {
    const wantedParent = found.get(input.parentKey);
    if (!visibleWith(wantedParent, input.sessionIds)) return { ok: false, reason: "not_found" };
    if (!native(wantedParent!)) return { ok: false, reason: "managed_relation" };
    parentId = wantedParent!.itemId;
    parentKey = wantedParent!.key;
  }
  if (managed.parent !== null && parentId !== managed.parent)
    return { ok: false, reason: "managed_relation" };
  if (yield* itemDependencyCycleSteps(q, targetId, wantedIds))
    return { ok: false, reason: "dependency_cycle" };
  for (let next = parentId; next !== null;) {
    if (next === targetId) return { ok: false, reason: "parent_cycle" };
    next = (yield* workItemParentSteps(q, next))?.id ?? null;
  }

  const existingIds = existingItems.map((entry) => entry.id);
  const sameBlockers =
    existingIds.length === wantedIds.length && wantedIds.every((id) => existingIds.includes(id));
  const sameParent = (currentParent?.id ?? null) === parentId;
  if (!sameBlockers || !sameParent) {
    yield* saveItemDependenciesSteps(q, targetId, itemRefs(wantedIds));
    yield* setWorkGroupParentSteps(q, targetId, parentId);
    // Invariant: A sub-issue waits together with its parent, so it can't start alone while the parent waits.
    if (parentId !== null && !sameParent && (yield* workWaitsSteps(q, parentId)))
      yield* leaveFlowSteps(q, targetId, input.now);
    yield* bumpWorkRelationsVersionSteps(q, targetId, input.now);
  }
  const blocking = yield* blockingIssuesSteps(q, targetId);
  const readiness = blocking.length > 0 ? ("blocked" as const) : ("ready" as const);
  return {
    ok: true,
    key: item.key,
    version: start.version + (sameBlockers && sameParent ? 0 : 1),
    dependsOn: blockers.map((blocker) => blocker.key),
    parentKey,
    readiness,
    blocking,
  };
}

export function* setWorkRelationsSteps(
  q: Q,
  input: SetWorkRelationsInput,
): Steps<SetWorkRelationsResult> {
  const result = yield* relationsResultSteps(q, input);
  if (result.ok)
    yield* auditWorkspaceAccessSteps(q, {
      workspaceId: input.workspaceId,
      userId: input.userId,
      action: "work.relations.accepted",
      subject: result.key,
      now: input.now,
    });
  return result;
}
