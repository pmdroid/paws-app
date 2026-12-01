import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { broadTestCheck } from "./facade";

const TEST = `  - { id: test, kind: command, gate: beforePR, exec: ["bun", "test"], timeoutSeconds: 60, ci: "test (*)", select: { runner: bun, full_on: ["scripts/**"] } }\n`;
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function write(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

function commit(repo: string, files: Record<string, string>): string {
  write(repo, files);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      encoding: "utf8",
    }).trim();
  git("add", ".");
  git("commit", "-qm", "change");
  return git("rev-parse", "HEAD");
}

async function broad(tests: number, change: Record<string, string>, items = TEST, from = "./a") {
  const repo = mkdtempSync(join(tmpdir(), "paws-broad-test-"));
  const origin = mkdtempSync(join(tmpdir(), "paws-broad-origin-"));
  dirs.push(repo, origin);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
  execFileSync("git", ["-C", repo, "remote", "add", "origin", origin]);
  const files: Record<string, string> = {
    ".agents/closeout.yaml": `specVersion: "0.1"\nitems:\n${items}`,
    "src/a.ts": "1;\n",
    "src/b.ts": 'export * from "./a";\n',
  };
  for (let i = 0; i < tests; i++) files[`src/a${i}.test.ts`] = `import "${from}";\n`;
  const base = commit(repo, files);
  execFileSync("git", ["-C", repo, "push", "-q", "origin", "main"]);
  const head = commit(repo, change);
  const covers = (ci: string) => ci === "test (*)";
  return (await broadTestCheck({ id: "test", repo, base, head, covers })).broad;
}

test("a 30-file selection is not broad; a full suite, 121 files or 121 before over_max is", async () => {
  expect(await broad(30, { "src/a.ts": "2;\n" })).toBe(false);
  expect(await broad(30, { "scripts/run.ts": "" })).toBe(true);
  expect(await broad(121, { "src/a.ts": "2;\n" })).toBe(true);
  const direct = TEST.replace('full_on: ["scripts/**"]', "max_selected: 120, over_max: direct");
  const change = { "src/a.test.ts": 'import "./a";\n', "src/a.ts": "2;\n" };
  expect(await broad(121, change, direct, "./b")).toBe(true);
});

test("only the test check is taken from CI, and only with a mapping that covers the shards", async () => {
  const unmapped = TEST.replace(', ci: "test (*)"', "");
  const other = TEST.replace("id: test", "id: other");
  expect(await broad(0, { "scripts/run.ts": "" }, unmapped + other)).toBe(false);
  expect(await broad(0, { "scripts/run.ts": "" }, TEST.replace("test (*)", "lint"))).toBe(false);
});
