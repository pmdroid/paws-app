import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import listed from "./linear-in-core.json";

const ROOT = join(import.meta.dir, "..");
const GLOB = new Bun.Glob("{src,scripts,packages}/**/*.{ts,tsx,js,json,sql,css,html,md,sh}");

/* Invariant: Shipped migrations never change, so they keep the names they were written with. */
const EXEMPT = [
  "src/db/drizzle-pg/",
  "packages/plugin-linear/",
  "src/dashboard/dist/",
  "scripts/test-timings/",
];

function isCore(path: string): boolean {
  return (
    !EXEMPT.some((prefix) => path.startsWith(prefix)) &&
    !/\.test\.tsx?$|(^|\/)(node_modules|dist)\//.test(path)
  );
}

function mentions(path: string, source: string): number {
  return `${path}\n${source.replaceAll("linear-gradient", "")}`.match(/linear/gi)?.length ?? 0;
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
          `${path} mentions Linear ${count} times, ${allowed[path] ?? 0} allowed: put it in packages/plugin-linear, or name it for issue sources in general`,
      ),
    ...Object.keys(allowed)
      .filter((path) => !found.has(path))
      .map((path) => `${path} no longer mentions Linear: remove it from linear-in-core.json`),
  ];
}

test("no file in core gains a mention of Linear", () => {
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

test("file names count, CSS gradients and the plugin's own files don't", () => {
  expect(mentions("src/db/linear-reads.ts", "")).toBe(1);
  expect(mentions("src/a.ts", "openLinear(linearIssueId)")).toBe(2);
  expect(mentions("src/a.css", "background: linear-gradient(0deg, red, blue)")).toBe(0);
  expect(isCore("packages/plugin-linear/src/index.ts")).toBe(false);
  expect(isCore("src/db/drizzle-pg/0178_linear_plugin_path.sql")).toBe(false);
  expect(isCore("src/loop/orchestrator.ts")).toBe(true);
});
