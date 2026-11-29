import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { scrubCommandEnv } from "./env";
import { changedLineRanges, git } from "./exec";

let repo: string;

function run(...args: string[]): string {
  const result = Bun.spawnSync(
    ["git", "-c", "user.name=Paws Test", "-c", "user.email=paws-test@example.invalid", ...args],
    { cwd: repo, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } },
  );
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

function commit(message: string): string {
  run("add", "-A");
  run("commit", "-q", "--no-gpg-sign", "-m", message);
  return run("rev-parse", "HEAD");
}

function largeLockfile(): { base: string; head: string } {
  run("init", "-q", "-b", "main");
  writeFileSync(path.join(repo, "app.ts"), "export const app = 1;\n");
  const base = commit("init");
  const lines = Array.from({ length: 12_000 }, (_, n) => `"package-${n}": "1.0.${n}-abcdef"`);
  writeFileSync(path.join(repo, "bun.lock"), `${lines.join("\n")}\n`);
  writeFileSync(path.join(repo, "app.ts"), "export const app = 2;\n");
  return { base, head: commit("task: add the lockfile") };
}

beforeEach(() => {
  repo = mkdtempSync(path.join(tmpdir(), "paws-exec-"));
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

test("changed line ranges are read from a diff larger than 256 KiB", async () => {
  const { base, head } = largeLockfile();
  const diff = run("diff", "--unified=0", base, head);
  expect(Buffer.byteLength(diff)).toBeGreaterThan(256 * 1024);
  const ranges = await changedLineRanges(repo, base, head, scrubCommandEnv());
  expect(ranges?.get("app.ts")).toEqual([[1, 1]]);
  expect(ranges?.get("bun.lock")).toEqual([[1, 12_000]]);
});

test("a git read past its stdout cap fails instead of returning a partial diff", async () => {
  const { base, head } = largeLockfile();
  const read = await git(repo, ["diff", "--unified=0", base, head], scrubCommandEnv(), 1024);
  expect(read.ok).toBe(false);
  expect(read.truncated).toBe(true);
});
