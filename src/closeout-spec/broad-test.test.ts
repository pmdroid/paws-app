import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { broadTestCheck } from "./facade";

const POLICY = `specVersion: "0.1"
items:
  - { id: test, kind: command, gate: beforePR, exec: ["bun", "test"], timeoutSeconds: 60, ci: "test (*)", select: { runner: bun, full_on: ["scripts/**"] } }
`;

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function write(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

function git(repo: string, ...args: string[]): string {
  const identity = ["-c", "user.name=t", "-c", "user.email=t@t"];
  return execFileSync("git", ["-C", repo, ...identity, ...args], { encoding: "utf8" }).trim();
}

function commit(repo: string, files: Record<string, string>): string {
  write(repo, files);
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "change");
  return git(repo, "rev-parse", "HEAD");
}

function repoWith(tests: number, policy = POLICY, from = "./a") {
  const repo = mkdtempSync(join(tmpdir(), "paws-broad-test-"));
  const policyRoot = mkdtempSync(join(tmpdir(), "paws-broad-policy-"));
  dirs.push(repo, policyRoot);
  write(policyRoot, { ".agents/closeout.yaml": policy });
  git(repo, "init", "-q", "-b", "main");
  const files: Record<string, string> = {
    "src/a.ts": "export const a = 1;\n",
    "src/b.ts": 'export * from "./a";\n',
  };
  for (let i = 0; i < tests; i++) files[`src/a${i}.test.ts`] = `import { a } from "${from}";\n`;
  return { repo, policyRoot, base: commit(repo, files) };
}

const covers = (ci: string) => ci === "test (*)";

test("a 30-file selection is not broad, a full suite or more than 120 files is", async () => {
  const small = { ...repoWith(30), covers };
  const head = commit(small.repo, { "src/a.ts": "export const a = 2;\n" });
  expect(await broadTestCheck({ ...small, head })).toBeNull();
  const full = commit(small.repo, { "scripts/run.ts": "" });
  expect(await broadTestCheck({ ...small, base: head, head: full })).toBe("test");
  const other = { ...small, base: head, head: full, covers: () => false };
  expect(await broadTestCheck(other)).toBeNull();
  const large = { ...repoWith(121), covers };
  const changed = commit(large.repo, { "src/a.ts": "export const a = 2;\n" });
  expect(await broadTestCheck({ ...large, head: changed })).toBe("test");
});

test("over_max direct counts the selection before the fallback, and two covering checks take none from CI", async () => {
  const direct = POLICY.replace('full_on: ["scripts/**"]', "max_selected: 120, over_max: direct");
  const barrel = { ...repoWith(121, direct, "./b"), covers };
  commit(barrel.repo, { "src/a.test.ts": 'import { a } from "./a";\n' });
  const head = commit(barrel.repo, { "src/a.ts": "export const a = 2;\n" });
  expect(await broadTestCheck({ ...barrel, head })).toBe("test");
  const two = POLICY + POLICY.split("\n")[2]!.replace("id: test", "id: other") + "\n";
  const both = { ...repoWith(0, two), covers };
  const full = commit(both.repo, { "scripts/run.ts": "" });
  expect(await broadTestCheck({ ...both, head: full })).toBeNull();
  const one = { ...repoWith(0), covers };
  expect(await broadTestCheck({ ...one, head: commit(one.repo, { "scripts/run.ts": "" }) })).toBe(
    "test",
  );
});
