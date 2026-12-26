import { isBlockerSatisfied } from "../core";
import { listManagedBlockerItemsSteps, type Q, type Steps } from "../db";

type Target = { workspaceId: string; itemId: string };
export type MergeEvidence = {
  merged: boolean;
  repository: string;
  targetBranch: string;
  pullRequestNumber: number;
  headSha: string;
  mergeSha: string | null;
};

export function* managedBlockerSatisfiedSteps(
  q: Q,
  target: Target,
  issue: string,
  linearCompleted: boolean,
): Steps<boolean> {
  const item = yield* managedBlockerItemSteps(q, target, issue);
  if (!item) return linearCompleted;
  return (
    !item.cancelRequested &&
    (isBlockerSatisfied(item) ||
      (item.delivery === "merge" && item.state === "completed" && linearCompleted))
  );
}

export function* managedBlockerItemSteps(q: Q, target: Target, issue: string) {
  const items = yield* listManagedBlockerItemsSteps(q, {
    ...target,
    issueId: issue,
    withRepository: true,
  });
  if (items.every((item) => item.state === "cancelled")) return null;
  const active = items.filter((item) => item.state !== "cancelled" && !item.cancelRequested);
  return (active.length > 0 ? active : items).at(-1)!;
}

export type BlockerEvidence = {
  satisfied: boolean;
  reason: string;
  checkedAt: number;
  merge?: MergeEvidence;
  release?: string | null;
  deployed?: boolean;
};
