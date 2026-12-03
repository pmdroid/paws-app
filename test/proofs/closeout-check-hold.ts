import { writeFileSync } from "node:fs";
import { createCloseoutSession, workspacePolicyFiles } from "../../src/closeout-spec";
import { listCheckHoldsSteps } from "../../src/db";
import { join } from "node:path";
import { ACME, type Proof } from "./harness";

const repaired = join(process.env.PAWS_VERIFY_ROOT ?? "/tmp", "rulecheck-installed");
let elapsed = 0;
const checks: { itemId: string; runId: string; passed: boolean }[] = [];
const FAILURE = "Rulecheck executable unavailable";
const issues = [
  ACME,
  ...[8, 9, 10].map((number) => ({
    issueId: `issue-acme-${number}`,
    identifier: `ACME-${number}`,
    sessionId: `session-acme-${number}`,
  })),
];

export default {
  covers: [
    "src/loop/check-hold.ts",
    "src/intake/check-hold.ts",
    "src/db/check-hold.ts",
    "src/loop/orchestrator.ts",
  ],
  clock: { now: () => Date.now() + elapsed, mono: () => performance.now() },
  async runnerChecks(options) {
    const session = createCloseoutSession(options.worktreePath, {
      policy: async () => workspacePolicyFiles(options.worktreePath),
    });
    await session.run("rules");
    const report = await session.report();
    const { required } = JSON.parse(report) as { required: { id: string; status: string }[] };
    checks.push({
      itemId: options.itemId,
      runId: options.runId,
      passed: required.some((check) => check.id === "rules" && check.status === "passed"),
    });
    return {
      role: "implementer",
      stopReason: "end_turn",
      timedOut: false,
      cancelled: false,
      authRequired: false,
      agentExited: true,
      closeoutReport: report,
    };
  },
  summary:
    "Three items hit the same rules failure. Paws holds the third in verification and reports why in Linear.",
  policy: `specVersion: "0.1"
items:
  - id: rules
    kind: command
    gate: beforePR
    exec: ["sh", "-c", "test -f '${repaired}' || { echo '${FAILURE}' >&2; exit 2; }"]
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
      if (issue !== issues[0] && issue !== issues[1]) continue;
      await proof.delegate(issue);
      await proof.waitFor(`${issue.identifier} uses its normal fix path`, async () =>
        ["awaiting_input", "failed", "manual"].includes((await proof.itemState(issue)) ?? ""),
      );
    }
    const third = issues[2]!;
    const earlierFixes = proof.launches.filter(({ purpose }) => purpose === "fix").length;
    const fourth = issues[3]!;
    const waitForHold = async (issue: typeof third) => {
      await proof.delegate(issue);
      return proof.waitFor(`Linear reports the shared rules failure for ${issue.identifier}`, () =>
        proof.linear.progress.some(
          (progress) =>
            progress.sessionId === issue.sessionId &&
            progress.body.includes("Paws re-checks it every 10 minutes."),
        ),
      );
    };
    const held = (await waitForHold(third)) && (await waitForHold(fourth));
    proof.expect(
      "the third and fourth items wait in verification",
      held &&
        (await proof.itemState(third)) === "verifying" &&
        (await proof.itemState(fourth)) === "verifying",
    );
    proof.expect(
      "only the first two items used fix turns",
      earlierFixes >= 2 &&
        proof.launches.filter(({ purpose }) => purpose === "fix").length === earlierFixes,
      proof.launches.map(({ purpose }) => purpose),
    );
    proof.expect(
      "main still contains only its seed commit before the repair",
      (await proof.originMainLog()).length === 1,
    );
    const before = checks.length;
    writeFileSync(repaired, "");
    elapsed += 10 * 60_000;
    const reran = await proof.waitFor(
      "the repaired runner passes for both held items",
      async () =>
        (await proof.store.run((q) => listCheckHoldsSteps(q))).length === 0 &&
        new Set(
          checks
            .slice(before)
            .filter((check) => check.passed)
            .map((check) => check.itemId),
        ).size === 2,
    );
    proof.expect(
      "the due probe and the released item run the repaired command in fresh runner turns",
      held &&
        reran &&
        checks
          .slice(before)
          .every((check) => !checks.slice(0, before).some((old) => old.runId === check.runId)),
      checks.slice(before),
    );
  },
} satisfies Proof;
