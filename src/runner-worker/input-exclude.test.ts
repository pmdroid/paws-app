import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git as runGit } from "../acp";
import { excludeRunnerInputs } from "./input-exclude";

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

async function checkout(): Promise<{ worktree: string; exclude: string }> {
  const root = mkdtempSync(join(tmpdir(), "paws-runner-input-exclude-"));
  roots.push(root);
  const worktree = join(root, "tree");
  await git(["init", "-q", "--initial-branch=main", worktree]);
  writeFileSync(join(worktree, "README.md"), "fixture\n");
  await git(["-C", worktree, "add", "README.md"]);
  await git(["-C", worktree, "commit", "-q", "-m", "fixture"]);
  const exclude = (
    await git(["-C", worktree, "rev-parse", "--path-format=absolute", "--git-path", "info/exclude"])
  ).trim();
  return { worktree, exclude };
}

function write(worktree: string, path: string) {
  mkdirSync(join(worktree, path, ".."), { recursive: true });
  writeFileSync(join(worktree, path), "input\n");
}

const lines = (exclude: string, rule: string) =>
  readFileSync(exclude, "utf8")
    .split("\n")
    .filter((line) => line === rule).length;

test("work item files stay out of git status and git add across commands", async () => {
  const { worktree, exclude } = await checkout();
  const first = ".paws-linear-inputs/files/screen.png";
  await excludeRunnerInputs(worktree, [first]);
  write(worktree, first);
  expect(lines(exclude, "/.paws-linear-inputs/")).toBe(1);
  expect(await git(["-C", worktree, "status", "--porcelain"])).toBe("");
  await git(["-C", worktree, "add", "-A"]);
  expect(await git(["-C", worktree, "diff", "--cached", "--name-only"])).toBe("");

  const second = "./.paws-linear-inputs/0123abcd/brief.pdf";
  await excludeRunnerInputs(worktree, [second, first]);
  write(worktree, second);
  expect(lines(exclude, "/.paws-linear-inputs/")).toBe(1);
  expect(await git(["-C", worktree, "status", "--porcelain"])).toBe("");
});

test("each Paws input folder gets its own line and other inputs add none", async () => {
  const { worktree, exclude } = await checkout();
  const before = readFileSync(exclude, "utf8");
  await excludeRunnerInputs(worktree, ["src/notes.txt", ".paws-top.txt"]);
  expect(readFileSync(exclude, "utf8")).toBe(before);
  await excludeRunnerInputs(worktree, [
    ".paws-visual-review/turn/mark.png",
    ".paws-linear-inputs/files/a.txt",
  ]);
  expect(lines(exclude, "/.paws-visual-review/")).toBe(1);
  expect(lines(exclude, "/.paws-linear-inputs/")).toBe(1);
  expect(lines(exclude, "/src/")).toBe(0);
});

test("an exclude file that can't be written fails the command", async () => {
  const { worktree, exclude } = await checkout();
  rmSync(exclude, { force: true });
  mkdirSync(exclude);
  await expect(excludeRunnerInputs(worktree, [".paws-linear-inputs/files/a.txt"])).rejects.toThrow(
    "Unsafe runner input workspace",
  );
});
