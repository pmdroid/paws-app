import type { WorkItemRecord } from "../db";

export function itemPathId(item: {
  id?: string;
  taskKey?: string | null;
  linearIssueId: string;
  linearIdentifier: string;
}): string {
  const name = item.linearIdentifier;
  return item.id && item.taskKey && !item.taskKey.startsWith("initial:")
    ? `${name.slice(0, 54)}-${item.id}`
    : name;
}

type BranchItem = Pick<
  WorkItemRecord,
  "id" | "taskKey" | "linearIssueId" | "linearIdentifier" | "continuesBranch" | "linkedPull"
>;

export function taskBranchKey(item: BranchItem): string {
  const continued = item.continuesBranch?.startsWith("paws/")
    ? item.continuesBranch.slice("paws/".length)
    : null;
  return continued || itemPathId(item).toLowerCase();
}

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
