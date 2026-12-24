import { isBlockerSatisfied, isTerminalWorkItemState } from "../core";
import {
  dependencyNodeKey,
  listDependencyBlockerItemsSteps,
  listItemBlockerNodesSteps,
  readItemDependencyTargetSteps,
  type DependencyBlockerItem,
  type DependencyNode,
  type ItemDependencyTarget,
  type Q,
  type ReadinessInputs,
  type Steps,
} from "../db";
import type { DependencyReadiness } from "./dependencies";

type Target = { itemId: string; inputs?: ReadinessInputs };

/**
 * The work item when its order comes from edges between work items: work that did not come from
 * Linear. Linear work keeps its order in the dependency snapshot and returns null.
 */
export function* itemOrderTargetSteps(q: Q, target: Target): Steps<ItemDependencyTarget | null> {
  const known = target.inputs?.items.get(target.itemId);
  if (known && known.issueId !== null) return null;
  return yield* readItemDependencyTargetSteps(q, target.itemId);
}

export type ItemOrderBlocker = { node: DependencyNode; key: string };

/** The blockers of `item` that are not met yet, in a stable order. */
export function* itemOrderBlockersSteps(
  q: Q,
  item: ItemDependencyTarget,
): Steps<ItemOrderBlocker[]> {
  const nodes = yield* listItemBlockerNodesSteps(q, item);
  const found = yield* listDependencyBlockerItemsSteps(q, nodes, item.id);
  const unmet: ItemOrderBlocker[] = [];
  for (const node of nodes) {
    const blocker = activeBlocker(found.get(dependencyNodeKey(node)) ?? []);
    if (
      blocker &&
      !blocker.cancelRequested &&
      (isBlockerSatisfied(blocker) || (blocker.splitClosed && blocker.state === "completed"))
    )
      continue;
    unmet.push({ node, key: blocker?.key ?? node.ref });
  }
  return unmet;
}

/**
 * The newest work item behind a dependency end that is still meant to finish. A cancelled one
 * counts only when nothing newer holds the same end, so a cancelled blocker keeps holding its
 * dependents, as a cancelled Linear sibling does.
 */
function activeBlocker(items: readonly DependencyBlockerItem[]): DependencyBlockerItem | null {
  const active = items.filter((item) => item.state !== "cancelled" && !item.cancelRequested);
  return (active.length > 0 ? active : items).at(-1) ?? null;
}

/**
 * Readiness of work ordered by edges between work items. The item may start once every blocker
 * has merged, or has completed when it only answers. Saving refuses cycles, so none is held here.
 */
export function* itemOrderReadinessSteps(
  q: Q,
  item: ItemDependencyTarget,
  includeHeld: boolean,
): Steps<DependencyReadiness> {
  const candidate =
    !item.cancelRequested &&
    (item.state === "queued" || (includeHeld && !isTerminalWorkItemState(item.state)));
  const ready = candidate && (yield* itemOrderBlockersSteps(q, item)).length === 0;
  return {
    generation: 0,
    readyItemIds: ready ? [item.id] : [],
    heldItemIds: candidate && !ready ? [item.id] : [],
    cycleHeldItemIds: [],
  };
}
