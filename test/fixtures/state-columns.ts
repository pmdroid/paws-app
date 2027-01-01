import { is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { pgSchema } from "../../src/db";

const WORD = "'(?:[^']|'')*'::text";
const COLUMN = '(?:\\w+|"[^"]+")';
const LIST = new RegExp(
  `^CHECK \\(\\((?:\\(${COLUMN} IS NULL\\) OR \\()?${COLUMN} = (?:ANY \\(ARRAY\\[(${WORD}(?:, ${WORD})*)\\]\\)|(${WORD}))\\)+$`,
);
export function listedWords(definition: string): string[] | null {
  const found = LIST.exec(definition);
  if (!found) return null;
  return [...(found[1] ?? found[2]!).matchAll(/'((?:[^']|'')*)'::text/g)].map((word) =>
    word[1]!.replaceAll("''", "'"),
  );
}

export type StateColumn = { table: string; column: string; words: readonly string[] | null };
export type ListCheck = { table: string; column: string; name: string; definition: string };
export type OpenColumn = { table: string; column: string; reason: string };

export const STATE_NAME = /(^|_)(state|status|outcome|phase|kind)$/;

export function stateProblems(
  columns: readonly StateColumn[],
  checks: readonly ListCheck[],
  open: readonly OpenColumn[],
): string[] {
  const at = (entry: { table: string; column: string }) => `${entry.table}.${entry.column}`;
  const problems: string[] = [];
  const lists = new Map<string, string[][]>();
  for (const check of checks) {
    const words = listedWords(check.definition);
    if (words) lists.set(at(check), [...(lists.get(at(check)) ?? []), words]);
  }
  const openNames = new Set(open.map(at));
  for (const column of columns) {
    const name = at(column);
    const found = lists.get(name) ?? [];
    if (column.words === null) {
      if (STATE_NAME.test(column.column) && !openNames.has(name))
        problems.push(`${name} has no word list in the schema`);
      continue;
    }
    if (found.length !== 1) {
      problems.push(`${name} has ${found.length} word-list CHECKs, expected 1`);
      continue;
    }
    for (const word of column.words)
      if (!found[0]!.includes(word)) problems.push(`${name}: the database refuses "${word}"`);
    for (const word of found[0]!)
      if (!column.words.includes(word)) problems.push(`${name}: the code doesn't know "${word}"`);
  }
  const byName = new Map(columns.map((column) => [at(column), column]));
  for (const name of openNames) {
    const column = byName.get(name);
    if (!column) problems.push(`${name} is on the open list but doesn't exist`);
    else if (column.words !== null || lists.has(name))
      problems.push(`${name} is on the open list but has a word list`);
  }
  return problems.sort();
}

export const OPEN_COLUMNS: readonly OpenColumn[] = [
  {
    table: "closeout_bypass_check",
    column: "kind",
    reason:
      "Keeps the check kind from closeout.yaml, also for a kind this Paws doesn't support, plus rule, rulecheck and an empty string.",
  },
  {
    table: "agent_closeout_event",
    column: "kind",
    reason:
      "Text of up to 256 characters that the runner sends (src/runner-protocol/events.ts:98).",
  },
  {
    table: "execution",
    column: "kind",
    reason:
      "Key of the open registry ExecutionKinds (src/db/execution-kinds.ts): today runner, merge, pull-request, step, ask, look, merged.",
  },
  {
    table: "issue_source_id",
    column: "kind",
    reason: "The issue provider plugin chooses it (src/plugins/api.ts:711).",
  },
  {
    table: "item_filed_issue",
    column: "source_kind",
    reason: "A provider name or managed-parent, managed-blocker.",
  },
  {
    table: "review_finding_issue",
    column: "source_kind",
    reason: "item or a provider name (src/db/task-blocks.ts:37).",
  },
  { table: "work_dependency", column: "blocker_kind", reason: "item or an issue provider id." },
  { table: "work_dependency", column: "blocked_kind", reason: "Same as blocker_kind." },
  {
    table: "workflow_step_said",
    column: "state",
    reason: "The plugin of the step names its own states (src/plugins/workflow-parts.ts).",
  },
  {
    table: "runner_package_state",
    column: "state",
    reason: "No code uses the table and it has no list.",
  },
];

export const schemaTables = (Object.values(pgSchema) as unknown[]).filter(
  (value): value is PgTable => is(value, PgTable),
);
