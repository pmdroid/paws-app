import { expect, test } from "bun:test";
import { formatPullRequestCloseout, formatRulecheckFindings } from "./summary";

test.each([0, 3])("Rulecheck sorts findings and counts %i stored omissions", (findingsOmitted) => {
  const findings = Array.from({ length: 12 }, (_, index) => ({
    path: index % 2 === 0 ? "b.ts" : "a.ts",
    line: 12 - index,
    column: 1,
    ruleId: "test-rule",
    remediation: "Use the shared helper.",
  }));
  const itemUrl = "https://paws.example/dashboard/issues/PAS-1";
  const formatted = formatRulecheckFindings(
    {
      findings,
      findingsOmitted,
      mode: "shadow",
      outcome: "findings",
      version: null,
      stderrTail: "",
    },
    itemUrl,
  );
  expect(formatted.count).toBe(12 + findingsOmitted);
  expect(formatted.lines).toEqual([
    ...[1, 3, 5, 7, 9, 11].map((line) => `[test-rule] a.ts:${line} — Use the shared helper.`),
    ...[2, 4, 6, 8].map((line) => `[test-rule] b.ts:${line} — Use the shared helper.`),
    `…and ${2 + findingsOmitted} more on the item page: ${itemUrl}`,
  ]);
});

const risk = "Risk: normal — no high-risk path changed";
const result = {
  outcome: "accepted",
  head: "abc123",
  base: "def456",
  fixAttempts: 1,
  evaluations: 2,
} as const;

test("Closeout groups passed and skipped checks below the visible result", () => {
  const summary = formatPullRequestCloseout(
    {
      ...result,
      decision: {
        items: [
          { id: "a|b", kind: "command", state: "passed", message: "A | B\r\nBoth passed" },
          {
            id: "typecheck",
            kind: "command",
            state: "passed",
            message:
              "from CI run https://github.com/acme/repo/actions/runs/42: `types, frontend` success, `types, backend` success",
          },
          { id: "review", kind: "review", state: "passed", message: "approved" },
          ...["root-vitest", "markdown", "adrs", "docs"].map((id) => ({
            id,
            kind: "command",
            state: "skipped",
            message: "no changed path matches",
          })),
        ],
      },
    },
    risk,
  );
  expect(summary).toBe(
    `**Closeout: accepted** at \`abc123\` (base \`def456\`) · 1 fix attempts · 2 evaluations · normal — no high-risk path changed

<details><summary>3 checks passed</summary>

| Check | Result |
| --- | --- |
| a\\|b | A \\| B<br>Both passed |
| typecheck | from CI run [42](https://github.com/acme/repo/actions/runs/42) (2 jobs) |
| review | approved |

</details>

<details><summary>4 skipped</summary>

- No changed path matches: root-vitest, markdown, adrs, docs

</details>`,
  );
});

test("a failed check and its full message appear before the collapsed checks", () => {
  const summary = formatPullRequestCloseout(
    {
      ...result,
      outcome: "blocked",
      decision: {
        items: [
          { id: "format", kind: "command", state: "passed", message: "passed" },
          { id: "lint", kind: "command", state: "failed", message: "exit 1\nUnexpected token" },
          { id: "docs", kind: "command", state: "skipped", message: "no changed path matches" },
        ],
      },
    },
    risk,
  );
  expect(summary.split("<details>")[0]).toContain(
    "- lint (command): failed — exit 1\n  Unexpected token\n\n",
  );
});
