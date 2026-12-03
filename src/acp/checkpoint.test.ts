import * as fs from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, spyOn, test } from "bun:test";
import { commitCheckpoint, commitCheckpointSync } from "./checkpoint";
import { git } from "./git";
import * as gitCommands from "./git";
import { linearInputRefusal } from "./input-exclude";
import { createWorktree, ensureBareMirror } from "./worktree";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("shutdown commits dirty files onto the item branch", async () => {
  const layout = await itemWorktree("ENG-21");
  await writeFile(join(layout.worktree.path, "notes.txt"), "dirty\n");

  const checkpoint = commitCheckpointSync(layout.worktree.path);
  expect(checkpoint.committed).toBe(true);
  expect(checkpoint.sha).toBe(
    (await git(["-C", layout.worktree.path, "rev-parse", "HEAD"])).trim(),
  );
  expect((await git(["-C", layout.worktree.path, "log", "-1", "--format=%s"])).trim()).toBe(
    "wip: shutdown",
  );
  expect((await git(["-C", layout.worktree.path, "branch", "--show-current"])).trim()).toBe(
    "paws/eng-21",
  );
  expect(commitCheckpointSync(layout.worktree.path).committed).toBe(false);
  expect(commitCheckpointSync(join(layout.root, "missing")).committed).toBe(false);
}, 20_000);

test("checkpoint excludes exact private paths despite ignore negation and force-added index entries", async () => {
  const layout = await itemWorktree("ENG-21");
  const tree = layout.worktree.path;
  const privatePath = "private [a]*?.txt";
  await writeFile(join(tree, privatePath), "private bytes\n");
  await writeFile(join(tree, "private ax.txt"), "ordinary change\n");
  await writeFile(join(tree, ".gitignore"), "!*\n");
  await git(["-C", tree, "add", "-f", "--", `:(literal)${privatePath}`]);
  const checkpoint = await commitCheckpoint(
    tree,
    "wip: safe inputs",
    undefined,
    undefined,
    undefined,
    [privatePath],
  );
  expect(checkpoint.committed).toBe(true);
  await expect(
    git(["-C", tree, "cat-file", "-e", `${checkpoint.sha}:${privatePath}`]),
  ).rejects.toThrow();
  expect(await git(["-C", tree, "show", `${checkpoint.sha}:private ax.txt`])).toBe(
    "ordinary change\n",
  );
  expect(await readFile(join(tree, privatePath), "utf8")).toBe("private bytes\n");
  expect(await git(["-C", tree, "ls-files", "--", `:(literal)${privatePath}`])).toBe("");
});

test("a fresh task worktree excludes the attachment folder and the save commit leaves it out", async () => {
  const layout = await itemWorktree("ENG-21");
  const tree = layout.worktree.path;
  const exclude = (
    await git(["-C", tree, "rev-parse", "--path-format=absolute", "--git-path", "info/exclude"])
  ).trim();
  expect((await readFile(exclude, "utf8")).split("\n")).toContain("/.paws-linear-inputs/");
  await mkdir(join(tree, ".paws-linear-inputs", "evidence"), { recursive: true });
  await writeFile(join(tree, ".paws-linear-inputs", "evidence", "x.png"), "png\n");
  await writeFile(join(tree, ".paws-linear-inputs", "forced.png"), "forced\n");
  await git(["-C", tree, "add", "-f", ".paws-linear-inputs/forced.png"]);
  await writeFile(join(tree, "code.ts"), "code\n");
  const checkpoint = await commitCheckpoint(tree, "Save changes the agent left uncommitted");
  expect(checkpoint.committed).toBe(true);
  expect(await git(["-C", tree, "show", "--name-only", "--format=", checkpoint.sha!])).toBe(
    "code.ts\n",
  );
  expect(await readFile(join(tree, ".paws-linear-inputs", "forced.png"), "utf8")).toBe("forced\n");
  expect(await git(["-C", tree, "ls-files", "--", ".paws-linear-inputs"])).toBe("");
  const before = await git(["-C", tree, "rev-parse", "HEAD"]);
  await git(["-C", tree, "add", "-f", ".paws-linear-inputs/forced.png"]);
  expect((await commitCheckpoint(tree)).committed).toBe(false);
  expect(await git(["-C", tree, "rev-parse", "HEAD"])).toBe(before);
  expect(await git(["-C", tree, "diff", "--cached", "--name-only"])).toBe("");
  expect(await readFile(join(tree, ".paws-linear-inputs", "forced.png"), "utf8")).toBe("forced\n");
});

test("a candidate that commits the attachment folder is refused", () => {
  expect(linearInputRefusal(["src/a.ts", ".paws-linear-inputs/x.png"])).toStartWith(
    ".paws-linear-inputs/ is Paws' attachment folder and can't be committed",
  );
  expect(linearInputRefusal(["src/a.ts", "docs/.paws-linear-inputs.md"])).toBeNull();
});

test("only excluded private inputs do not create an empty checkpoint", async () => {
  const layout = await itemWorktree("ENG-21");
  const tree = layout.worktree.path;
  const before = await git(["-C", tree, "rev-parse", "HEAD"]);
  await writeFile(join(tree, "private.txt"), "private bytes\n");
  await git(["-C", tree, "add", "-f", "private.txt"]);
  const checkpoint = await commitCheckpoint(
    tree,
    "wip: private only",
    undefined,
    undefined,
    undefined,
    ["private.txt"],
  );
  expect(checkpoint.committed).toBe(false);
  expect(await git(["-C", tree, "rev-parse", "HEAD"])).toBe(before);
  expect(await readFile(join(tree, "private.txt"), "utf8")).toBe("private bytes\n");
});

for (const phase of ["add", "commit"] as const) {
  test(`abort during checkpoint ${phase} preserves the branch, staged entries and dirty files`, async () => {
    const layout = await itemWorktree("ENG-21");
    const tree = layout.worktree.path;
    await writeFile(join(tree, "README.md"), "staged\n");
    await git(["-C", tree, "add", "README.md"]);
    await writeFile(join(tree, "README.md"), "unstaged\n");
    await writeFile(join(tree, "partial.txt"), "partial\n");
    const index = (
      await git(["-C", tree, "rev-parse", "--path-format=absolute", "--git-path", "index"])
    ).trim();
    const beforeIndex = await readFile(index);
    const beforeHead = (await git(["-C", tree, "rev-parse", "HEAD"])).trim();
    const controller = new AbortController();
    const originalGit = gitCommands.git;
    let reached = false;
    const calls = spyOn(gitCommands, "git").mockImplementation(async (args, options) => {
      const result = await originalGit(args, options);
      if (args.includes(phase) || (phase === "commit" && args.includes("commit-tree"))) {
        reached = true;
        controller.abort();
      }
      return result;
    });
    try {
      const checkpoint = await commitCheckpoint(tree, "wip: interrupted", controller.signal);
      expect(reached).toBe(true);
      expect(checkpoint.committed).toBe(false);
      expect((await originalGit(["-C", tree, "rev-parse", "HEAD"])).trim()).toBe(beforeHead);
      expect(await readFile(index)).toEqual(beforeIndex);
      expect(await readFile(join(tree, "README.md"), "utf8")).toBe("unstaged\n");
      expect(await readFile(join(tree, "partial.txt"), "utf8")).toBe("partial\n");
    } finally {
      calls.mockRestore();
    }
  });
}

for (const conflict of ["lock", "index", "head"] as const) {
  test(`checkpoint publication preserves concurrent ${conflict} changes`, async () => {
    const layout = await itemWorktree("ENG-21");
    const tree = layout.worktree.path;
    await writeFile(join(tree, "partial.txt"), "partial\n");
    const index = (
      await git(["-C", tree, "rev-parse", "--path-format=absolute", "--git-path", "index"])
    ).trim();
    let expectedIndex = await readFile(index);
    let expectedHead = (await git(["-C", tree, "rev-parse", "HEAD"])).trim();
    const originalGit = gitCommands.git;
    let reached = false;
    const calls = spyOn(gitCommands, "git").mockImplementation(async (args, options) => {
      const result = await originalGit(args, options);
      if (args.includes("commit-tree")) {
        reached = true;
        if (conflict === "lock") await writeFile(`${index}.lock`, "operator lock\n");
        if (conflict === "index") {
          await originalGit(["-C", tree, "add", "partial.txt"]);
          expectedIndex = await readFile(index);
        }
        if (conflict === "head") {
          expectedHead = result.trim();
          await originalGit(["-C", tree, "update-ref", "HEAD", expectedHead]);
        }
      }
      return result;
    });
    try {
      await expect(commitCheckpoint(tree)).rejects.toThrow();
      expect(reached).toBe(true);
      expect((await originalGit(["-C", tree, "rev-parse", "HEAD"])).trim()).toBe(expectedHead);
      expect(await readFile(index)).toEqual(expectedIndex);
      expect(await readFile(join(tree, "partial.txt"), "utf8")).toBe("partial\n");
      if (conflict === "lock")
        expect(await readFile(`${index}.lock`, "utf8")).toBe("operator lock\n");
      else await expect(readFile(`${index}.lock`)).rejects.toThrow();
    } finally {
      calls.mockRestore();
    }
  });
}

test("checkpoint rolls back its ref when locked index publication fails", async () => {
  const layout = await itemWorktree("ENG-21");
  const tree = layout.worktree.path;
  await writeFile(join(tree, "partial.txt"), "partial\n");
  const index = (
    await git(["-C", tree, "rev-parse", "--path-format=absolute", "--git-path", "index"])
  ).trim();
  const originalIndex = await readFile(index);
  const originalHead = (await git(["-C", tree, "rev-parse", "HEAD"])).trim();
  let reached = false;
  const rename = spyOn(fs, "renameSync").mockImplementation(() => {
    const currentHead = Bun.spawnSync(["git", "-C", tree, "rev-parse", "HEAD"]);
    expect(new TextDecoder().decode(currentHead.stdout).trim()).not.toBe(originalHead);
    reached = true;
    throw new Error("injected index rename failure");
  });
  try {
    await expect(commitCheckpoint(tree)).rejects.toThrow("injected index rename failure");
    expect(reached).toBe(true);
    expect((await git(["-C", tree, "rev-parse", "HEAD"])).trim()).toBe(originalHead);
    expect(await readFile(index)).toEqual(originalIndex);
    expect(await readFile(join(tree, "partial.txt"), "utf8")).toBe("partial\n");
    await expect(readFile(`${index}.lock`)).rejects.toThrow();
  } finally {
    rename.mockRestore();
  }
});

test("async checkpoint publishes a clean index and skips hooks and signing", async () => {
  const layout = await itemWorktree("ENG-21");
  const tree = layout.worktree.path;
  const hooks = join(layout.root, "hooks");
  await mkdir(hooks);
  await writeFile(join(hooks, "pre-commit"), "exit 1\n", { mode: 0o700 });
  await git(["-C", tree, "config", "core.hooksPath", hooks]);
  await git(["-C", tree, "config", "commit.gpgsign", "true"]);
  await git(["-C", tree, "config", "gpg.program", "/usr/bin/false"]);
  await writeFile(join(tree, "partial.txt"), "partial\n");
  const checkpoint = await commitCheckpoint(tree);
  expect(checkpoint.committed).toBe(true);
  expect((await git(["-C", tree, "rev-parse", "HEAD"])).trim()).toBe(checkpoint.sha ?? "");
  expect(await git(["-C", tree, "status", "--porcelain"])).toBe("");
  expect(await git(["-C", tree, "show", "HEAD:partial.txt"])).toBe("partial\n");
  expect((await git(["-C", tree, "log", "-1", "--format=%an <%ae>"])).trim()).toBe(
    "Paws <paws@localhost>",
  );
  expect((await commitCheckpoint(tree)).committed).toBe(false);
});

test("async checkpoint commits a same-size rewrite in the index timestamp", async () => {
  const layout = await itemWorktree("ENG-21");
  const tree = layout.worktree.path;
  const file = join(tree, "ok.txt");
  await git(["-C", tree, "config", "core.trustctime", "false"]);
  const stamp = Math.floor(Date.now() / 1000) - 10;
  await writeFile(file, "revision-1\n");
  fs.utimesSync(file, stamp, stamp);
  expect((await commitCheckpoint(tree)).committed).toBe(true);
  const index = (
    await git(["-C", tree, "rev-parse", "--path-format=absolute", "--git-path", "index"])
  ).trim();
  await writeFile(file, "revision-2\n");
  fs.utimesSync(file, stamp, stamp);
  fs.utimesSync(index, stamp, stamp);

  const checkpoint = await commitCheckpoint(tree);
  expect(checkpoint.committed).toBe(true);
  expect(await git(["-C", tree, "show", `${checkpoint.sha}:ok.txt`])).toBe("revision-2\n");
  expect(await git(["-C", tree, "status", "--porcelain"])).toBe("");
});

async function itemWorktree(itemId: string) {
  const root = await mkdtemp(join(tmpdir(), "paws-ckpt-"));
  roots.push(root);
  const source = join(root, "checkout");
  const pawsRoot = join(root, "home");
  await initRepo(source);
  const mirror = await ensureBareMirror({
    remoteUrl: source,
    owner: "acme",
    repo: "demo",
    pawsRoot,
  });
  const worktree = await createWorktree({ owner: "acme", repo: "demo", itemId, pawsRoot });
  return { root, pawsRoot, mirror, worktree };
}

async function initRepo(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await git(["init", "-b", "main"], { cwd: dir });
  await writeFile(join(dir, "README.md"), "hello\n");
  await git(["-C", dir, "add", "README.md"]);
  await git([
    "-C",
    dir,
    "-c",
    "user.email=test@example.com",
    "-c",
    "user.name=Test",
    "commit",
    "-m",
    "init",
  ]);
}
