type Git = (args: string[]) => Promise<string>;

export async function checkoutLookWorktree(
  bundle: string,
  worktree: string,
  git: Git,
  commit: string,
): Promise<void> {
  await git([
    "-c",
    "core.hooksPath=/dev/null",
    "clone",
    "-q",
    "--no-checkout",
    "--",
    bundle,
    worktree,
  ]);
  const fetched = (
    await git(["-C", worktree, "rev-parse", "--verify", `${commit}^{commit}`])
  ).trim();
  await git(["-C", worktree, "config", "core.hooksPath", "/dev/null"]);
  await git(["-C", worktree, "checkout", "-q", "--detach", fetched]);
  await git(["-C", worktree, "remote", "remove", "origin"]);
  await git(["-C", worktree, "update-ref", "refs/remotes/origin/main", fetched]);
  await verifyLookCheckout(worktree, fetched, git);
}

export async function verifyLookCheckout(
  worktree: string,
  fetched: string,
  git: Git,
): Promise<void> {
  const head = (await git(["-C", worktree, "rev-parse", "--verify", "HEAD^{commit}"])).trim();
  const main = (
    await git(["-C", worktree, "rev-parse", "--verify", "refs/remotes/origin/main^{commit}"])
  ).trim();
  if (head !== fetched || main !== fetched)
    throw new Error("The checkout's HEAD is not the wanted commit");
  if ((await git(["-C", worktree, "status", "--porcelain", "--untracked-files=all"])).trim())
    throw new Error("The checkout is not clean");
}
