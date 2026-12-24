import { isBlockerSatisfied, isTerminalWorkItemState, type BlockerHold } from "../core";
import {
  dependencyNodeKey,
  getConfirmedRemoteMergeSteps,
  listDependencyBlockerItemsSteps,
  listItemBlockerNodesSteps,
  meetBlockerHoldSteps,
  readItemDependencyTargetSteps,
  type Db,
  type DependencyBlockerItem,
  type DependencyNode,
  type ItemDependencyTarget,
  type Q,
  type ReadinessInputs,
  type Steps,
} from "../db";
import { itemRunnerOnReleaseSteps } from "../runner-placement";
import type { DependencyReadiness, RunnerReleases, RunningDeploy } from "./dependencies";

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
    const key = blocker?.key ?? node.ref;
    if (node.hold) {
      // What met the hold came from the blocker's confirmed merge.
      if (
        node.holdMet &&
        (node.hold === "deploy" || (yield* itemRunnerOnReleaseSteps(q, item.id, node.holdMet)))
      )
        continue;
      unmet.push({ node, key: blocker?.mergeSha ? HOLD_TEXT[node.hold](key) : key });
      continue;
    }
    if (
      blocker &&
      !blocker.cancelRequested &&
      (isBlockerSatisfied(blocker) || (blocker.splitClosed && blocker.state === "completed"))
    )
      continue;
    unmet.push({ node, key });
  }
  return unmet;
}

const HOLD_TEXT: Record<BlockerHold, (key: string) => string> = {
  runner_release: (key) => `waiting for a runner release with ${key}`,
  deploy: (key) => `waiting for the ${key} fix to be deployed`,
};

/** Looks for the release or the deploy that has the merge of each labelled blocker of `itemId`. */
export async function checkBlockerHolds(
  store: Db,
  itemId: string,
  checks: { releases?: RunnerReleases; deployed?: RunningDeploy },
): Promise<void> {
  const waiting = await store.run(function* (q) {
    const nodes = (yield* listItemBlockerNodesSteps(q, { id: itemId })).flatMap((node) =>
      node.hold && !node.holdMet ? [{ ...node, hold: node.hold }] : [],
    );
    const found = yield* listDependencyBlockerItemsSteps(q, nodes, itemId);
    const merged = [];
    for (const node of nodes) {
      const blocker = activeBlocker(found.get(dependencyNodeKey(node)) ?? []);
      const merge = blocker && (yield* getConfirmedRemoteMergeSteps(q, blocker.id));
      if (merge?.mergeSha)
        merged.push({
          node,
          mergeSha: merge.mergeSha,
          repository: `${merge.repositoryOwner}/${merge.repositoryName}`,
        });
    }
    return merged;
  });
  for (const { node, mergeSha, repository } of waiting) {
    const met =
      node.hold === "runner_release"
        ? await checks.releases?.(repository, mergeSha)
        : (await checks.deployed?.(mergeSha)) === true
          ? mergeSha
          : null;
    if (met) await store.transaction((q) => meetBlockerHoldSteps(q, itemId, node, met));
  }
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
