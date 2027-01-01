import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git as runGit } from "../acp";
import { checkoutLookWorktree, verifyLookCheckout } from "./look-checkout";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const env = {
  PATH: "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.com",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.com",
};
const git = (args: string[]) => runGit(args, { env });

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "paws-look-checkout-"));
  roots.push(root);
  const source = join(root, "source");
  await git(["init", "-q", "--initial-branch=main", source]);
  writeFileSync(join(source, "README.md"), "fixture\n");
  await git(["-C", source, "add", "."]);
  await git(["-C", source, "commit", "-q", "-m", "first"]);
  const bundle = join(root, "look.bundle");
  await git(["-C", source, "bundle", "create", "-q", bundle, "refs/heads/main"]);
  const worktree = join(root, "worktree");
  const fetched = (await git(["-C", source, "rev-parse", "main"])).trim();
  await checkoutLookWorktree(bundle, worktree, git, fetched);
  return { worktree, fetched };
}

test("a look checkout is a clean git worktree at the wanted commit", async () => {
  const { worktree, fetched } = await fixture();
  expect((await git(["-C", worktree, "rev-parse", "HEAD"])).trim()).toBe(fetched);
  expect((await git(["-C", worktree, "remote"])).trim()).toBe("");
});

test("a look checkout whose HEAD differs from the wanted commit is refused", async () => {
  const { worktree, fetched } = await fixture();
  writeFileSync(join(worktree, "README.md"), "moved\n");
  await git(["-C", worktree, "commit", "-q", "-am", "moved"]);
  await expect(verifyLookCheckout(worktree, fetched, git)).rejects.toThrow(
    "The checkout's HEAD is not the wanted commit",
  );
});

test("a look checkout with local changes is refused before the turn", async () => {
  const { worktree, fetched } = await fixture();
  writeFileSync(join(worktree, "README.md"), "changed\n");
  await expect(verifyLookCheckout(worktree, fetched, git)).rejects.toThrow(
    "The checkout is not clean",
  );
});
