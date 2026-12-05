import { expect, test } from "bun:test";
import { formatPullRequestCloseout } from "./summary";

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
