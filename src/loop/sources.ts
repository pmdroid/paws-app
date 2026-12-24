import { isIssueKey, LINEAR_PROVIDER } from "../core";
import type { WorkItemRecord } from "../db";

/**
 * Directory and branch key for one work item.
 * GitHub ids use the same `gh-<owner>-<repo>-<n>` key the pull request push uses.
 * Legacy source keys that cannot be a path segment use the internal item id.
 */
export function itemPathId(item: { id?: string; taskKey?: string | null; key: string }): string {
  const name = isIssueKey(item.key) ? item.key : item.id;
  if (!name || !isIssueKey(name)) throw new Error("Invalid item path");
  return item.id && item.taskKey && !item.taskKey.startsWith("initial:")
    ? `${name.slice(0, 54)}-${item.id}`
    : name;
}

type BranchItem = Pick<
  WorkItemRecord,
  "id" | "taskKey" | "key" | "continuesBranch" | "linkedPull"
> & { branchName?: string | null; issue?: WorkItemRecord["issue"] };

/** An item that continues an earlier one pushes to that item's branch, so its pull request stays. */
export function taskBranchKey(item: BranchItem): string {
  const continued = item.continuesBranch?.startsWith("paws/")
    ? item.continuesBranch.slice("paws/".length)
    : null;
  if (continued) return continued;
  const key = itemPathId(item);
  return item.issue && item.issue.provider !== LINEAR_PROVIDER && item.branchName === `paws/${key}`
    ? key
    : key.toLowerCase();
}

/** Where a new worktree starts: the linked pull request's head, the continued branch's tip, else main. */
export function worktreeStartRef(item: BranchItem): string | undefined {
  if (item.linkedPull) return item.linkedPull.headSha;
  return item.continuesBranch ? `origin/${worktreeBranch(item)}` : undefined;
}

export function worktreeBranch(item: BranchItem): string {
  return item.linkedPull?.headBranch ?? `paws/${taskBranchKey(item)}`;
}

export function linkedBranch(item: BranchItem): { branch: string } | Record<string, never> {
  return item.linkedPull ? { branch: item.linkedPull.headBranch } : {};
}
