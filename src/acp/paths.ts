import { join, relative } from "node:path";
import { isLocalRepository } from "../core";

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

export function assertSafeSegment(value: string, label: string): void {
  if (!SAFE_SEGMENT.test(value)) {
    throw new Error(`${label} must be a single path segment of letters, numbers, '.', '_' or '-'`);
  }
}

/* Invariant: A registered folder's files are named under `_local`. No GitHub owner starts with `_`,
 * so the two never meet.
 */
const LOCAL_OWNER = "_local";

export function mirrorPath(root: string, owner: string, repo: string): string {
  if (repo === "" && isLocalRepository(owner)) {
    const folder = owner.slice("local:".length);
    assertSafeSegment(folder, "folder ID");
    return join(root, "repos", LOCAL_OWNER, `${folder.toUpperCase()}.git`);
  }
  assertSafeSegment(owner, "owner");
  assertSafeSegment(repo, "repo");
  return join(root, "repos", owner, `${repo}.git`);
}

export function localRepositoryAtMirror(root: string, path: string): `local:${string}` | null {
  const name = relative(join(root, "repos", LOCAL_OWNER), path);
  const folder = /^([0-9A-HJKMNP-TV-Z]{26})\.git$/.exec(name)?.[1];
  return folder === undefined ? null : `local:${folder}`;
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
