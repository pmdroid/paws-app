import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSync, Visitor } from "oxc-parser";

const ROOT = new URL("..", import.meta.url).pathname;

/* Why: A key only stops a second save. What a message means is saved with it (`about`, `author`, `series`, `concerns`, `kept`), so its key can change without changing what Paws does. */
const KEY =
  /\b(sourceKey|source_key|idempotencyKey|idempotency_key|eventId|event_id|requestKey|request_key|postKey|messageKey)\b/;
const READS = new Set([
  ...["startsWith", "endsWith", "includes", "indexOf", "lastIndexOf", "split", "slice"],
  ...["substring", "substr", "match", "matchAll", "search", "replace", "test", "exec"],
  ...["like", "ilike", "notLike", "notIlike"],
]);
const SQL_READS =
  /split_part|starts_with|\bi?like\b|similar to|regexp_|~|substring|substr|strpos|position\s*\(|\b(left|right)\s*\(/i;

/* Invariant: Keys of other things than messages. Never add a reader of a message here. */
const OTHER_KEYS: Record<string, string> = {
  "src/db/alert-destinations.ts": "deliveries of alerts",
  "src/db/workspace-webhooks.ts": "deliveries of webhooks",
  "src/db/work-start.ts": "work starts",
  "src/db/item-filed-issues.ts": "work starts",
  "src/work-start/start.ts": "work starts",
  "src/probe-collector/storage.ts": "work starts",
  "packages/plugin-linear/src/linear/source.ts": "starts that Linear sent",
};

function keyReads(file: string, source: string): string[] {
  const parsed = parseSync(file, source);
  expect(parsed.errors).toEqual([]);
  const text = (node: { start: number; end: number }) => source.slice(node.start, node.end);
  const found: string[] = [];
  const add = (node: { start: number; end: number }) =>
    found.push(
      `${file}:${source.slice(0, node.start).split("\n").length} ${text(node).replace(/\s+/g, " ").slice(0, 120)}`,
    );
  new Visitor({
    CallExpression(node) {
      const { callee } = node;
      const member = callee.type === "MemberExpression";
      const named = member ? callee.property : callee;
      const name = named.type === "Identifier" ? named.name : "";
      if (!READS.has(name)) return;
      const first = node.arguments[0];
      const receiver = member ? text(callee.object) : "";
      // Why: `q.exec(…)` runs a whole query, which names keys without reading them.
      if (name === "exec" && receiver === "q") return;
      if (KEY.test(receiver) || (first && KEY.test(text(first)))) add(node);
    },
    TaggedTemplateExpression(node) {
      const words = node.quasi.quasis.map((part) => part.value.raw).join(" ");
      if (KEY.test(text(node)) && SQL_READS.test(words)) add(node);
    },
  }).visit(parsed.program);
  return found;
}

test("no code decides from the prefix of a message key", () => {
  const found: string[] = [];
  const unused = new Set(Object.keys(OTHER_KEYS));
  for (const file of new Bun.Glob("{src,packages}/**/*.{ts,tsx}").scanSync(ROOT)) {
    if (/\.test\.tsx?$|node_modules/.test(file)) continue;
    const source = readFileSync(join(ROOT, file), "utf8");
    if (!KEY.test(source)) continue;
    const reads = keyReads(file, source);
    if (reads.length > 0 && unused.delete(file)) continue;
    found.push(...reads);
  }
  expect(found).toEqual([]);
  expect([...unused]).toEqual([]);
});

test("the check finds each way to read a key", () => {
  for (const source of [
    'row.idempotencyKey.startsWith("merged:")',
    "FINAL.test(row.sourceKey)",
    "FINAL.exec(String(row.sourceKey))",
    'like(sessionActivity.sourceKey, "post:fail:%")',
    'event.eventId.slice("activity:".length)',
    'row.idempotencyKey.split(":")',
    "sql`split_part(${outbox.idempotencyKey}, ':', 2)`",
    "sql`source_key LIKE 'post:%'`",
  ])
    expect(keyReads("sample.ts", source), source).toHaveLength(1);
  for (const source of [
    "eq(outbox.idempotencyKey, key)",
    'eq(sessionActivity.about, "merged")',
    "sql`${outbox.idempotencyKey} = ${key}`",
    "q.exec(q.orm.delete(outbox).where(eq(outbox.idempotencyKey, key)))",
  ])
    expect(keyReads("sample.ts", source), source).toEqual([]);
});
