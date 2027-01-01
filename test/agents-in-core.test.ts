import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import listed from "./agents-in-core.json";

const ROOT = join(import.meta.dir, "..");
const GLOB = new Bun.Glob("{src,packages}/**/*.{ts,tsx,js,json,sql,css,html,md,sh}");

/* Invariant: Shipped migrations never change, so they keep the names they were written with. */
const EXEMPT = [
  "src/db/drizzle-pg/",
  "packages/plugin-",
  "src/dashboard/dist/",
  "src/dashboard/test/",
  "src/acp/testing/",
];

/* Why: Repositories keep skills, hooks and instructions under these names, whichever agent reads them. */
const REPOSITORY_FILES =
  /\.claude\/skills|\.claude\/settings\.json|\.claude-plugin|\.codex\/skills|\.opencode\/skills?|CLAUDE\.md|claude\.local\.md|CLAUDE_PROJECT_DIR|CLAUDE_PLUGIN_ROOT/g;

function isCore(path: string): boolean {
  return (
    !EXEMPT.some((prefix) => path.startsWith(prefix)) &&
    !/\.test\.tsx?$|\/fake[^/]*\.ts$|(^|\/)(node_modules|dist)\//.test(path)
  );
}

function mentions(path: string, source: string): number {
  const text = `${path}\n${source.replaceAll(REPOSITORY_FILES, "")}`;
  return text.match(/claude|codex|opencode|grok/gi)?.length ?? 0;
}

function violations(
  found: ReadonlyMap<string, number>,
  allowed: Readonly<Record<string, number>>,
): string[] {
  return [
    ...[...found]
      .filter(([path, count]) => count > (allowed[path] ?? 0))
      .map(
        ([path, count]) =>
          `${path} names an agent ${count} times, ${allowed[path] ?? 0} allowed: put it in the agent's plugin, or ask the installed plugins for it`,
      ),
    ...Object.keys(allowed)
      .filter((path) => !found.has(path))
      .map((path) => `${path} no longer names an agent: remove it from agents-in-core.json`),
  ];
}

test("no file in core gains the name of an agent", () => {
  const found = new Map<string, number>();
  for (const path of [...GLOB.scanSync({ cwd: ROOT })].sort()) {
    if (!isCore(path)) continue;
    const count = mentions(path, readFileSync(join(ROOT, path), "utf8"));
    if (count > 0) found.set(path, count);
  }
  expect(violations(found, listed)).toEqual([]);
});

test("a new file, a new mention and a stale entry fail, and fewer mentions pass", () => {
  const allowed = { "src/a.ts": 2, "src/b.ts": 2, "src/gone.ts": 1 };
  const found = new Map([
    ["src/a.ts", 1],
    ["src/b.ts", 3],
    ["src/new.ts", 1],
  ]);
  expect(violations(found, allowed).map((line) => line.split(" ")[0])).toEqual([
    "src/b.ts",
    "src/new.ts",
    "src/gone.ts",
  ]);
});

test("file names count, repository files and the plugins' own files don't", () => {
  expect(mentions("src/db/codex-reads.ts", "")).toBe(1);
  expect(mentions("src/a.ts", 'agent === "claude" ? "Claude" : "OpenCode"')).toBe(3);
  expect(mentions("src/a.ts", "read CLAUDE.md, .claude/skills and .codex/skills")).toBe(0);
  expect(isCore("packages/plugin-claude/src/index.ts")).toBe(false);
  expect(isCore("src/db/drizzle-pg/0001_agents.sql")).toBe(false);
  expect(isCore("src/acp/fake-agent.ts")).toBe(false);
  expect(isCore("src/loop/orchestrator.ts")).toBe(true);
});
