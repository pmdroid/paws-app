import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseSync, Visitor } from "oxc-parser";

const ROOT = new URL("../", import.meta.url).pathname;
const KEY =
  /\b(sourceKey|source_key|idempotencyKey|idempotency_key|eventId|event_id|requestKey|request_key|postKey)\b/;
const READS =
  /^(startsWith|endsWith|includes|(lastI|i)ndexOf|split|slice|substring|match|matchAll|search|replace|test|exec|i?like|notI?[lL]ike)$/;
const SQL_READS =
  /split_part|starts_with|\bi?like\b|regexp_|~|substring|strpos|\b(left|right)\s*\(/i;

/* Invariant: The reads that don't ask what a session message means. Lower a number when a read goes, and never raise one. */
const ALLOWED: Record<string, readonly [reads: number, why: string]> = {
  "src/dashboard/src/live/provider.ts": [9, "the item or run that an outbox row belongs to"],
  "src/db/alerts.ts": [1, "the item that an outbox row belongs to"],
  "src/db/outbox.ts": [2, "the item or run that an outbox row belongs to"],
  "src/db/session-done.ts": [1, "the next number for a new key"],
  "src/db/alert-destinations.ts": [1, "deliveries of alerts"],
  "src/db/workspace-webhooks.ts": [1, "deliveries of webhooks"],
  "src/db/item-filed-issues.ts": [2, "work starts"],
  "src/db/work-start.ts": [4, "work starts"],
  "src/probe-collector/storage.ts": [1, "work starts"],
  "src/work-start/start.ts": [1, "work starts"],
  "src/tracker-issues/work.ts": [2, "work starts"],
  "src/outside-requests/live-writer.ts": [1, "the form of a key that a client sends"],
  "packages/plugin-linear/src/linear/source.ts": [1, "session starts that Linear sent"],
  "packages/plugin-linear/src/linear/session-mirror.ts": [2, "how a mirror shows an event"],
  "src/session-mirror/mirror.ts": [3, "how a mirror shows an event"],
  "src/loop/activity-policy.ts": [2, "how a mirror shows an event"],
};

function keyReads(file: string, source: string): string[] {
  const { program, errors } = parseSync(file, source);
  expect(errors).toEqual([]);
  type Node = { start: number; end: number };
  const text = (node: Node) => source.slice(node.start, node.end);
  const aliases = new Set<string>();
  const isKey = (node: Node) => KEY.test(text(node)) || aliases.has(text(node));
  new Visitor({
    VariableDeclarator({ id, init }) {
      if (id.type !== "Identifier" || !init) return;
      if (/^(Identifier|Member|Logical|Conditional|Template)/.test(init.type) && isKey(init))
        aliases.add(id.name);
    },
    Property({ key, value }) {
      if (value.type === "Identifier" && KEY.test(text(key))) aliases.add(value.name);
    },
  }).visit(program);
  const found: string[] = [];
  new Visitor({
    CallExpression(node) {
      const { callee } = node;
      const member = callee.type === "MemberExpression";
      // Why: `q.exec(…)` runs a whole query, which names keys without reading them.
      if (!READS.test(text(member ? callee.property : callee)) || text(callee) === "q.exec") return;
      if ((member && isKey(callee.object)) || (node.arguments[0] && isKey(node.arguments[0])))
        found.push(text(node));
    },
    TaggedTemplateExpression(node) {
      const words = node.quasi.quasis.map((part) => part.value.raw).join(" ");
      const key = KEY.test(text(node)) || node.quasi.expressions.some(isKey);
      if (key && SQL_READS.test(words)) found.push(text(node));
    },
  }).visit(program);
  return found;
}

test("no code decides from the prefix of a message key", () => {
  const found: Record<string, string[]> = {};
  for (const file of new Bun.Glob("{src,packages}/**/*.{ts,tsx}").scanSync(ROOT)) {
    if (/\.test\.tsx?$|node_modules/.test(file)) continue;
    const source = readFileSync(ROOT + file, "utf8");
    const reads = KEY.test(source) ? keyReads(file, source) : [];
    if (reads.length !== (ALLOWED[file]?.[0] ?? 0)) found[file] = reads;
  }
  expect(found).toEqual({});
});

test.each([
  'row.idempotencyKey.startsWith("merged:")',
  'const key = row.idempotencyKey; key.startsWith("merged:")',
  'const key = row.sourceKey; const saved = key; saved.startsWith("merged:")',
  'const { sourceKey: key } = row; key.split(":")',
  "FINAL.test(row.sourceKey)",
  'like(sessionActivity.sourceKey, "post:fail:%")',
  "sql`split_part(${outbox.idempotencyKey}, ':', 2)`",
  "const key = outbox.idempotencyKey; sql`split_part(${key}, ':', 2)`",
])("the check finds %s", (source) => expect(keyReads("a.ts", source)).toHaveLength(1));
