import { mkdir } from "node:fs/promises";
import { repositoryIdOf } from "../core";
import { branchName, mirrorPath, worktreePath } from "./paths";
import {
  createItemCheckout,
  createWorktree,
  ensureBareMirror,
  ensureCandidateRef,
} from "./worktree";
import { runAgent } from "./run";
import type { ExecuteItemOptions, ExecuteItemResult } from "./types";

export async function executeItem({
  storedCandidate,
  ...options
}: ExecuteItemOptions): Promise<ExecuteItemResult> {
  const stored = storedCandidate === true && options.workspace !== undefined;
  const independent = options.mirrors === false || storedCandidate === true;
  const mirror =
    stored || independent
      ? {
          path: independent
            ? worktreePath(options.pawsRoot, options.itemId)
            : mirrorPath(options.pawsRoot, options.owner, options.repo),
        }
      : await ensureBareMirror({
          remoteUrl: options.remoteUrl,
          owner: options.owner,
          repo: options.repo,
          pawsRoot: options.pawsRoot,
          ...(options.networkGit ? { networkGit: options.networkGit } : {}),
        });
  const placement = {
    owner: options.owner,
    repo: options.repo,
    itemId: options.itemId,
    pawsRoot: options.pawsRoot,
    ...(options.startRef ? { startRef: options.startRef } : {}),
  };
  let worktree: { path: string; branch: string };
  if (options.workspace !== undefined) {
    if (!stored) await ensureCandidateRef(placement);
    await mkdir(options.workspace, { recursive: true, mode: 0o700 });
    worktree = { path: options.workspace, branch: branchName(options.itemId) };
  } else
    worktree = independent
      ? await createItemCheckout(options)
      : await createWorktree({
          ...placement,
          remoteUrl: options.remoteUrl,
          networkGit: options.networkGit,
          ...(options.checkoutExclusions ? { checkoutExclusions: options.checkoutExclusions } : {}),
        });
  const run = await (options.promptRunner ?? runAgent)({
    ...options,
    role: options.role ?? "implementer",
    repository: repositoryIdOf(options),
    worktreePath: worktree.path,
  });
  return {
    mirrorPath: mirror.path,
    worktreePath: worktree.path,
    branch: worktree.branch,
    run,
  };
}
