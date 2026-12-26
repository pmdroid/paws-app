import { isIssueKey, LINEAR_PROVIDER } from "../core";
import type { WorkItemRecord } from "../db";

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

export function worktreeStartRef(item: BranchItem): string | undefined {
  if (item.linkedPull) return item.linkedPull.headSha;
  return item.continuesBranch ? `origin/${worktreeBranch(item)}` : undefined;
}

export function worktreeBranch(item: BranchItem): string {
  return item.linkedPull?.headBranch ?? `paws/${taskBranchKey(item)}`;
}

export function ciBranch(item: BranchItem): string {
  return `paws-ci/${taskBranchKey(item)}`;
}

export function linkedBranch(item: BranchItem): { branch: string } | Record<string, never> {
  return item.linkedPull ? { branch: item.linkedPull.headBranch } : {};
}
