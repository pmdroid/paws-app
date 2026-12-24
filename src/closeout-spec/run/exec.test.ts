import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { scrubCommandEnv } from "./env";
import { changedLineRanges, changedLines, git } from "./exec";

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

test("a deletion-only file counts only its removed lines", async () => {
  run("init", "-q", "-b", "main");
  const body = Array.from({ length: 10 }, (_, n) => `line ${n}`).join("\n");
  for (const name of ["a.txt", "b.txt", "c.txt"]) writeFileSync(path.join(repo, name), `${body}\n`);
  const base = commit("init");
  const kept = Array.from({ length: 5 }, (_, n) => `line ${n}`).join("\n");
  for (const name of ["a.txt", "b.txt", "c.txt"]) writeFileSync(path.join(repo, name), `${kept}\n`);
  const head = commit("task: delete lines");
  expect(await changedLines(repo, base, head, scrubCommandEnv())).toBe(15);
});

test("a binary file still counts as one changed line", async () => {
  run("init", "-q", "-b", "main");
  writeFileSync(path.join(repo, "blob.bin"), Buffer.from([0, 1, 2, 3]));
  const base = commit("init");
  writeFileSync(path.join(repo, "blob.bin"), Buffer.from([0, 4, 5, 6, 7]));
  const head = commit("task: change the blob");
  expect(await changedLines(repo, base, head, scrubCommandEnv())).toBe(1);
});

test("a spawn that fails for lack of file descriptors settles as not started", async () => {
  const exec = path.join(import.meta.dir, "exec.ts");
  const script = `
    import { closeSync, openSync } from "node:fs";
    import { spawnArgv } from ${JSON.stringify(exec)};
    const held = [];
    try { for (;;) held.push(openSync("/dev/null", "r")); } catch {}
    const results = [];
    for (let free = 0; free < 24; free++) {
      const spawned = await spawnArgv(["true"], ${JSON.stringify(repo)}, {}, 30);
      results.push({ started: spawned.started, exitCode: spawned.exitCode, stderr: spawned.stderr });
      closeSync(held.pop());
    }
    console.log(JSON.stringify(results));
  `;
  const child = Bun.spawn(
    ["sh", "-c", 'ulimit -n 256 && exec "$0" -e "$1"', process.execPath, script],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(stderr).toBe("");
  const results = JSON.parse(stdout.trim()) as Array<{
    started: boolean;
    exitCode: number | null;
    stderr: string;
  }>;
  for (const result of results) {
    if (result.started) expect(result.exitCode).toBe(0);
    else expect(result.stderr).toContain("EMFILE");
  }
  expect(results.some((result) => result.stderr.includes("posix_spawn"))).toBe(true);
  expect(results.at(-1)?.started).toBe(true);
});
