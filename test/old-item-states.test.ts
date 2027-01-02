import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { WORK_ITEM_STATES } from "../src/core";
import listed from "./old-item-states.json";

const ROOT = join(import.meta.dir, "..");
const GLOB = new Bun.Glob("{src,packages}/**/*.{ts,tsx}");

/* Why: The list holds results of checks, plugins and runs that have a word in common with a state of work. */
const LISTED: Readonly<Record<string, number>> = listed;
/* Invariant: These words name a state of work and, compared with a `state`, nothing else. */
const ONLY_WORK = ["planning", "proposed", "recovering", "merge_queue", "manual"];
const ITEM = String.raw`(?:\w*[iI]tem|\w*[wW]ork|current|fresh|stored|saved|blocker|placed|mine)`;
const any = WORK_ITEM_STATES.join("|");
const only = ONLY_WORK.join("|");

const PATTERNS = [
  // Why: `item.state === "queued"`, and the same the other way round.
  String.raw`\b${ITEM}\)?[?!]?\.state\s*[!=]==?\s*"(?:${any})"`,
  String.raw`"(?:${any})"\s*[!=]==?\s*${ITEM}[?!]?\.state\b`,
  String.raw`\b\w*[sS]tate\s*[!=]==?\s*"(?:${only})"`,
  // Why: `eq(workItem.state, "queued")` and `inArray(item.state, ["queued", …])`.
  String.raw`\b(?:eq|ne)\(\s*[\w.]*${ITEM}\.state,\s*"(?:${any})"`,
  String.raw`\b(?:inArray|notInArray)\(\s*[\w.]*${ITEM}\.state,\s*\[`,
  // Why: `work_item.state = 'queued'` and `state NOT IN ('merged', …)`.
  String.raw`\b(?:work_item|${ITEM}|wi|i)\.state\s*(?:=|!=|<>|(?:NOT\s+)?IN\s*\()\s*'(?:${any})'`,
  String.raw`\bstate\s*(?:=|!=|<>|(?:NOT\s+)?IN\s*\()\s*'(?:${only})'`,
].map((pattern) => new RegExp(pattern, "g"));

const isRead = (path: string) =>
  !/\.test\.tsx?$|(^|\/)(node_modules|dist|testing|test)\//.test(path) &&
  !path.startsWith("src/db/drizzle-pg/");

const comparisons = (source: string) =>
  PATTERNS.reduce((sum, pattern) => sum + (source.match(pattern)?.length ?? 0), 0);

function violations(
  found: ReadonlyMap<string, number>,
  allowed: Readonly<Record<string, number>>,
): string[] {
  return [
    ...[...found]
      .filter(([path, count]) => count > (allowed[path] ?? 0))
      .map(
        ([path, count]) =>
          `${path} compares the state of work with an old word ${count} times, ${allowed[path] ?? 0} allowed: ask isAt(work, …), or isAtSql(q, item, …) in SQL`,
      ),
    ...Object.keys(allowed)
      .filter((path) => !found.has(path))
      .map((path) => `${path} no longer does: remove it from old-item-states.json`),
  ];
}

test("code asks where work is, and never compares its state with an old word", () => {
  const found = new Map<string, number>();
  for (const path of [...GLOB.scanSync({ cwd: ROOT })].sort()) {
    if (!isRead(path)) continue;
    const count = comparisons(readFileSync(join(ROOT, path), "utf8"));
    if (count > 0) found.set(path, count);
  }
  expect(violations(found, LISTED)).toEqual([]);
});
