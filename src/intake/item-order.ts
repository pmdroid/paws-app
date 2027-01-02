import { isBlockerSatisfied, type BlockerHold } from "../core";
import {
  dependencyNodeKey,
  getConfirmedRemoteMergeSteps,
  listDependencyBlockerItemsSteps,
  listItemBlockerNodesSteps,
  readItemDependencyTargetSteps,
  meetBlockerHoldSteps,
  type Db,
  type DependencyBlockerItem,
  type DependencyNode,
  type ItemDependencyTarget,
  type Q,
  type Steps,
} from "../db";
import { itemRunnerOnReleaseSteps } from "../runner-placement";

export type RunningDeploy = (mergeSha: string, signal?: AbortSignal) => Promise<boolean | string>;

export type RunnerReleases = (
  repository: string,
  mergeSha: string,
  signal?: AbortSignal,
) => Promise<string | null>;

export type ItemOrderBlocker = {
  node: DependencyNode;
  key: string;
  blocker?: DependencyBlockerItem;
};

export function* itemOrderBlockersSteps(
  q: Q,
  item: ItemDependencyTarget,
): Steps<ItemOrderBlocker[]> {
  const nodes = (yield* listItemBlockerNodesSteps(q, item)).filter(
    (node) => node.releasedAt === undefined,
  );
  const found = yield* listDependencyBlockerItemsSteps(q, nodes, item.id);
  const unmet: ItemOrderBlocker[] = [];
  for (const node of nodes) {
    const blocker = activeBlocker(found.get(dependencyNodeKey(node)) ?? []);
    const key = blocker?.key ?? node.key ?? node.ref;
    if (node.hold) {
      if (
        node.holdMet &&
        (node.hold === "deploy" || (yield* itemRunnerOnReleaseSteps(q, item.id, node.holdMet)))
      )
        continue;
      unmet.push({
        node,
        blocker: blocker ?? undefined,
        key: blocker?.mergeSha ? HOLD_TEXT[node.hold](key) : key,
      });
      continue;
    }
    if (
      blocker &&
      !blocker.cancelRequested &&
      (isBlockerSatisfied(blocker) || (blocker.splitClosed && blocker.state === "completed"))
    )
      continue;
    unmet.push({ node, key, blocker: blocker ?? undefined });
  }
  return unmet;
}

export function* stoppedBlockersSteps(q: Q, itemId: string) {
  const item = yield* readItemDependencyTargetSteps(q, itemId);
  if (!item) return [];
  const blockers = yield* itemOrderBlockersSteps(q, item);
  return stopped(blockers);
}

function stopped(blockers: ItemOrderBlocker[]) {
  return blockers.flatMap(({ node, blocker }) => {
    if (!blocker || isBlockerSatisfied(blocker)) return [];
    const { id, key, state } = blocker;
    if (
      state !== "failed" &&
      state !== "cancelled" &&
      !(state === "completed" && blocker.delivery === "merge" && !blocker.splitClosed)
    )
      return [];
    return [{ node, id, key, state }];
  });
}

export function blockerIdentity({ id, node }: { id: string; node: DependencyNode }) {
  return JSON.stringify([node.kind, node.ref, id]);
}

export function* mergeBlockersSteps(q: Q, itemId: string) {
  const item = yield* readItemDependencyTargetSteps(q, itemId);
  if (!item) return null;
  const all = yield* itemOrderBlockersSteps(q, item);
  if (!all.length) return null;
  const missing = stopped(all);
  const line =
    "Waiting for " +
    all.map(({ key, blocker }) => key + " (" + (blocker?.state ?? "open") + ")").join(", ") +
    ".";
  return {
    line: missing.length ? line + " Merge without it releases only the stopped blockers." : line,
    stopped: missing.map(blockerIdentity).sort(),
  };
}

const HOLD_TEXT: Record<BlockerHold, (key: string) => string> = {
  runner_release: (key) => `waiting for a runner release with ${key}`,
  deploy: (key) => `waiting for the ${key} fix to be deployed`,
};

export async function checkBlockerHolds(
  store: Db,
  itemId: string,
  checks: { releases?: RunnerReleases; deployed?: RunningDeploy },
): Promise<void> {
  const waiting = await store.run(function* (q) {
    const nodes = (yield* listItemBlockerNodesSteps(q, { id: itemId })).flatMap((node) =>
      node.releasedAt === undefined && node.hold && !node.holdMet
        ? [{ ...node, hold: node.hold }]
        : [],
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

/* Why: The newest work item behind a dependency end that is still meant to finish. A cancelled one counts only when nothing newer holds the same end, so a cancelled blocker keeps holding its dependents. */
function activeBlocker(items: readonly DependencyBlockerItem[]): DependencyBlockerItem | null {
  return items.at(-1) ?? null;
}
