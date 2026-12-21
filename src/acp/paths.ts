import { join } from "node:path";

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

export function assertSafeSegment(value: string, label: string): void {
  if (!SAFE_SEGMENT.test(value)) {
    throw new Error(`${label} must be a single path segment of letters, numbers, '.', '_' or '-'`);
  }
}

export function mirrorPath(root: string, owner: string, repo: string): string {
  assertSafeSegment(owner, "owner");
  assertSafeSegment(repo, "repo");
  return join(root, "repos", owner, `${repo}.git`);
}

export function worktreePath(root: string, itemId: string): string {
  assertSafeSegment(itemId, "item id");
  return join(root, "worktrees", itemId);
}

export function branchName(itemId: string): string {
  assertSafeSegment(itemId, "item id");
  return `paws/${itemId.toLowerCase()}`;
}

export function candidateRef(itemId: string): string {
  assertSafeSegment(itemId, "item id");
  return `refs/paws/candidates/${itemId}`;
}

export function runDir(root: string, runId: string): string {
  assertSafeSegment(runId, "run id");
  return join(root, "runs", runId);
}
