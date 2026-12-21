import { isTerminalWorkItemState, type WorkItemState } from "../core";
import {
  ITEM_DEPENDENCY,
  keyedWorkItemsSteps,
  openItemBlockersSteps,
  saveItemDependenciesSteps,
  type KeyedWorkItem,
  type Q,
  type Steps,
} from "../db";

export const MAX_WORK_DEPENDENCIES = 20;

export type WorkDependenciesRefusal =
  | "not_found"
  | "work_finished"
  | "dependency_cycle"
  | "too_many_dependencies";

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

function* reachesSteps(q: Q, target: string, from: readonly string[]): Steps<boolean> {
  const seen = new Set<string>();
  let frontier = [...new Set(from)];
  while (frontier.length > 0) {
    if (frontier.includes(target)) return true;
    for (const id of frontier) seen.add(id);
    const edges = yield* openItemBlockersSteps(q, frontier);
    frontier = [...new Set(edges.map((edge) => edge.blocker))].filter((id) => !seen.has(id));
  }
  return false;
}

export function* setWorkDependenciesSteps(
  q: Q,
  input: SetWorkDependenciesInput,
): Steps<SetWorkDependenciesResult> {
  const wanted = [...new Set(input.dependsOn)];
  if (wanted.length > MAX_WORK_DEPENDENCIES) return { ok: false, reason: "too_many_dependencies" };
  const readable = new Set(input.repositories.map((name) => name.toLowerCase()));
  const visible = (item: KeyedWorkItem | undefined): item is KeyedWorkItem =>
    item !== undefined && item.repository !== null && readable.has(item.repository);
  const found = yield* keyedWorkItemsSteps(q, input.workspaceId, [input.key, ...wanted]);
  const target = found.get(input.key);
  if (!visible(target) || (target.startedBy ?? target.proposedBy) !== input.userId)
    return { ok: false, reason: "not_found" };
  if (isTerminalWorkItemState(target.state)) return { ok: false, reason: "work_finished" };
  if (wanted.includes(input.key)) return { ok: false, reason: "dependency_cycle" };
  const blockers = wanted.map((key) => found.get(key));
  if (!blockers.every(visible)) return { ok: false, reason: "not_found" };
  const ids = blockers.map((blocker) => blocker.itemId);
  if (ids.includes(target.itemId) || (yield* reachesSteps(q, target.itemId, ids)))
    return { ok: false, reason: "dependency_cycle" };
  yield* saveItemDependenciesSteps(
    q,
    target.itemId,
    ids.map((ref) => ({ kind: ITEM_DEPENDENCY, ref })),
  );
  return {
    ok: true,
    itemId: target.itemId,
    blockers: blockers.map(({ key, state }) => ({ key, state })),
  };
}
