import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fillMissingObjects, MissingObjectsError } from "./missing-objects";

const env = {
  PATH: "/usr/bin:/bin",
  HOME: tmpdir(),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", "-C", cwd, ...args], { env });
  return {
    code: result.exitCode,
    stdout: result.stdout.toString().trim(),
    stderr: result.stderr.toString(),
  };
}

function ok(cwd: string, ...args: string[]) {
  const result = git(cwd, ...args);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

function fixture(partial: boolean) {
  const root = mkdtempSync(join(tmpdir(), "paws-missing-"));
  roots.push(root);
  const remote = join(root, "github.git");
  const source = join(root, "source");
  const worktree = join(root, "worktree");
  ok(root, "init", "--bare", "-b", "main", remote);
  ok(remote, "config", "uploadpack.allowFilter", "true");
  ok(remote, "config", "uploadpack.allowAnySHA1InWant", "true");
  ok(root, "init", "-b", "main", source);
  writeFileSync(join(source, "a.txt"), "base\n");
  ok(source, "add", ".");
  ok(source, "commit", "-m", "base");
  const base = ok(source, "rev-parse", "HEAD");
  ok(source, "checkout", "-b", "old");
  writeFileSync(join(source, "b.txt"), "intermediate\n");
  ok(source, "add", ".");
  ok(source, "commit", "-m", "intermediate");
  const intermediate = ok(source, "rev-parse", "HEAD");
  const blob = ok(source, "rev-parse", "HEAD:b.txt");
  writeFileSync(join(source, "b.txt"), "final\n");
  ok(source, "commit", "-am", "final");
  ok(source, "push", remote, "main", "old");
  ok(
    root,
    "clone",
    ...(partial ? ["--filter=blob:none"] : []),
    "-b",
    "old",
    `file://${remote}`,
    worktree,
  );
  ok(worktree, "config", "remote.origin.url", "/nonexistent/paws-snapshot-has-no-remote");
  const head = ok(worktree, "rev-parse", "HEAD");
  return { root, remote, worktree, base, head, intermediate, blob };
}

function bundle(f: ReturnType<typeof fixture>) {
  return git(
    f.worktree,
    "bundle",
    "create",
    join(f.root, "candidate.bundle"),
    "HEAD",
    `^${f.base}`,
  );
}

test("a missing blob a carried-over commit needs is fetched from the remote before bundling", async () => {
  const f = fixture(true);
  expect(bundle(f).code).not.toBe(0);
  const fetched = await fillMissingObjects({
    worktree: f.worktree,
    head: f.head,
    bases: [f.base],
    remoteUrl: f.remote,
    env,
  });
  expect(fetched).toEqual([f.blob]);
  expect(bundle(f).code).toBe(0);
});

test("an unreachable remote reports the missing blob and the first commit that needs it", async () => {
  const f = fixture(true);
  rmSync(f.remote, { recursive: true, force: true });
  const failure = await fillMissingObjects({
    worktree: f.worktree,
    head: f.head,
    bases: [f.base],
    remoteUrl: f.remote,
    env,
  }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(MissingObjectsError);
  expect((failure as MissingObjectsError).objects).toEqual([f.blob]);
  expect((failure as MissingObjectsError).commit).toBe(f.intermediate);
});

test("no address to read from reports the missing blob without fetching", async () => {
  const f = fixture(true);
  const failure = await fillMissingObjects({
    worktree: f.worktree,
    head: f.head,
    bases: [f.base],
    remoteUrl: undefined,
    env,
  }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(MissingObjectsError);
  expect((failure as MissingObjectsError).message).toContain("no address to read from");
});

test("a worktree with no missing objects runs no fetch", async () => {
  const f = fixture(false);
  const calls: string[][] = [];
  const fetched = await fillMissingObjects({
    worktree: f.worktree,
    head: f.head,
    bases: [f.base],
    remoteUrl: f.remote,
    env,
    fetch: async (objects) => {
      calls.push(objects);
    },
  });
  expect(fetched).toEqual([]);
  expect(calls).toEqual([]);
  expect(bundle(f).code).toBe(0);
});

test("verified scanner history hydrates a deleted intermediate blob and refuses if the relay cannot supply it", async () => {
  const f = fixture(true);
  const blocked = await fillMissingObjects({
    worktree: f.worktree,
    head: f.head,
    bases: [f.base],
    remoteUrl: undefined,
    env,
    verifyComplete: true,
  }).catch((error: unknown) => error);
  expect(blocked).toBeInstanceOf(MissingObjectsError);
  const fetched = await fillMissingObjects({
    worktree: f.worktree,
    head: f.head,
    bases: [f.base],
    remoteUrl: f.remote,
    env,
    verifyComplete: true,
  });
  expect(fetched).toEqual([f.blob]);
  expect(ok(f.worktree, "show", f.intermediate + ":b.txt")).toBe("intermediate");
});
