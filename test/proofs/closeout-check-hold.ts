import { writeFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { JOB_KIND } from "../../src/core";
import { listJobs, runPendingJobNowSteps } from "../../src/db";
import { seed } from "../pglite-fixtures";
import { join } from "node:path";
import { ACME, type Proof } from "./harness";

const repaired = join(process.env.PAWS_VERIFY_ROOT ?? "/tmp", "rulecheck-installed");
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
  files: {
    ".agents/probes/rules.ts": `import { existsSync } from "node:fs";
if (!existsSync(${JSON.stringify(repaired)})) {
  console.error(${JSON.stringify(FAILURE)});
  process.exit(2);
}
`,
    ".agents/paws.yaml": `version: 1
probes:
  - id: rules
    summary: Run Rulecheck
    probe: .agents/probes/rules.ts
    failOn: P1
    onFail: approve
`,
  },
  policy: `specVersion: "0.1"
items:
  - { id: test, kind: command, gate: beforePR, exec: ["true"], timeoutSeconds: 10 }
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
      "the third item spends no fix round and asks no approval",
      proof.launches.filter(({ purpose }) => purpose === "fix").length === earlierFixes &&
        !proof.linear.questions.some(({ sessionId }) => sessionId === third.sessionId),
    );
    if (!held) return;
    writeFileSync(repaired, "");
    const now = Date.now();
    const probe = (await listJobs(proof.store)).find(
      (job) => job.queue === JOB_KIND.reverify && job.status === "pending",
    )!;
    await seed(proof.store, (q) =>
      q.orm
        .update(q.t.closeoutCheckHold)
        .set({ probeAt: now })
        .where(eq(q.t.closeoutCheckHold.checkId, "rules")),
    );
    await proof.store.transaction((q) => runPendingJobNowSteps(q, probe.id, now));
    proof.expect(
      "the repaired probe lets the held item merge",
      await proof.waitFor(
        "the held item merges",
        async () => (await proof.itemState(third)) === "merged",
      ),
    );
  },
} satisfies Proof;
