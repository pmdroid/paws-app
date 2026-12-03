import { join } from "node:path";
import { ACME, type Proof } from "./harness";

const FAILURE = "Rulecheck executable unavailable";
const issues = [
  ACME,
  ...[8, 9].map((number) => ({
    issueId: `issue-acme-${number}`,
    identifier: `ACME-${number}`,
    sessionId: `session-acme-${number}`,
  })),
];

export default {
  covers: ["src/loop/check-hold.ts", "src/intake/check-hold.ts", "src/db/check-hold.ts"],
  summary:
    "Three items hit the same rules failure. Paws holds the third in verification and reports why in Linear.",
  policy: `specVersion: "0.1"
items:
  - id: rules
    kind: command
    gate: beforePR
    exec: ["sh", "-c", "echo '${FAILURE}' >&2; exit 2"]
    timeoutSeconds: 10
`,
  agent: ({ purpose, worktree }) =>
    purpose === "implement"
      ? [
          { type: "fs_write", path: join(worktree, "widgets.txt"), content: "Counted shelves\n" },
          { type: "terminal", command: "git", args: ["add", "widgets.txt"], cwd: worktree },
          {
            type: "terminal",
            command: "git",
            args: ["commit", "-m", "Count shelves"],
            cwd: worktree,
          },
        ]
      : [],
  async run(proof) {
    for (const issue of issues) {
      proof.linear.epics.set(issue.issueId, {
        linearIssueId: issue.issueId,
        identifier: issue.identifier,
        title: "Count shelves",
        description: null,
        subIssues: [],
      });
      if (issue === issues[2]) break;
      await proof.delegate(issue);
      await proof.waitFor(`${issue.identifier} uses its normal fix path`, async () =>
        ["awaiting_input", "failed", "manual"].includes((await proof.itemState(issue)) ?? ""),
      );
    }
    const third = issues[2]!;
    const earlierFixes = proof.launches.filter(({ purpose }) => purpose === "fix").length;
    await proof.delegate(third);
    const held = await proof.waitFor("Linear reports the shared rules failure", () =>
      proof.linear.progress.some(
        (progress) =>
          progress.sessionId === third.sessionId &&
          progress.body.includes("Paws re-checks it every 10 minutes."),
      ),
    );
    proof.expect(
      "the third item waits in verification",
      held && (await proof.itemState(third)) === "verifying",
    );
    proof.expect(
      "only the first two items used fix turns",
      earlierFixes >= 2 &&
        proof.launches.filter(({ purpose }) => purpose === "fix").length === earlierFixes,
      proof.launches.map(({ purpose }) => purpose),
    );
    proof.expect(
      "main still contains only its seed commit",
      (await proof.originMainLog()).length === 1,
    );
  },
} satisfies Proof;
