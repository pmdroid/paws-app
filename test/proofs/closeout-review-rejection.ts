import { join } from "node:path";
import { type FakeStep } from "../../src/acp/testing/script";
import { type Proof } from "./harness";

const FAILURE = "Acme must count shelf b";
const REPEATED = "Files that failed review more than once";
let reviews = 0;

function commit(worktree: string, content: string, message: string): FakeStep[] {
  return [
    { type: "fs_write", path: join(worktree, "widgets.txt"), content },
    { type: "terminal", command: "git", args: ["add", "widgets.txt"], cwd: worktree },
    {
      type: "terminal",
      command: "git",
      args: [
        "-c",
        "user.name=Acme Agent",
        "-c",
        "user.email=agent@acme.test",
        "commit",
        "-q",
        "-m",
        message,
      ],
      cwd: worktree,
    },
  ];
}

export default {
  covers: [
    "src/closeout/**",
    "src/closeout-spec/**",
    "src/loop/closeout-recovery.ts",
    "src/loop/closeout-focus.ts",
    "src/loop/operations.ts",
    "src/loop/orchestrator.ts",
  ],
  summary:
    "An independent P1 review sends the item back with its finding text and location; a second failure in the same file adds that file's history to the next fix prompt, and the item merges.",
  files: {
    ".agents/skills/acme-review/SKILL.md":
      "---\nname: acme-review\ndescription: Acme review\n---\nReview the change.",
  },
  reviewer: {
    async review() {
      return {
        session: "acme-review",
        model: "acme-review-model",
        provider: "acme",
        findings:
          reviews++ < 2
            ? [
                {
                  severity: "P1",
                  location: "widgets.txt:1",
                  explanation: FAILURE,
                  evidence: "shelf b is absent",
                },
              ]
            : [],
      };
    },
  },
  policy: `specVersion: "0.1"
retry:
  maxFailedAttemptsPerItem: 3
  scope: task
items:
  - id: independent-review
    kind: review
    gate: beforePR
    skill: .agents/skills/acme-review/SKILL.md
    failOn: P1
    independence:
      differentSession: true
      differentModel: true
`,
  agent: (input) =>
    ["implement", "fix"].includes(input.purpose)
      ? input.prompt.includes(REPEATED)
        ? commit(input.worktree, "shelf a: 12\nshelf b: 7\nshelf c: 1\n", "Count every shelf")
        : input.prompt.includes(FAILURE)
          ? [
              { type: "list_checks" },
              ...commit(input.worktree, "shelf a: 12\nshelf b: 7\n", "Count shelf b"),
            ]
          : commit(input.worktree, "shelf a: 12\n", "Count widgets per shelf")
      : [],
  async run(proof) {
    await proof.start();
    const merged = await proof.waitFor(
      "the item is merged",
      async () =>
        ["merged", "failed", "manual", "cancelled"].includes((await proof.itemState()) ?? ""),
      120_000,
    );
    await proof.waitFor("queued posts are saved", () => false, 1_000);
    const turns = proof.launches.filter((launch) => ["implement", "fix"].includes(launch.purpose));
    const purposes = proof.launches.map((launch) => launch.purpose);
    proof.expect(
      "the first turn commits without the line, so Closeout sends the item back",
      turns.length >= 2 &&
        turns[0]!.purpose === "implement" &&
        !turns[0]!.prompt.includes(FAILURE) &&
        (await proof.transitions()).some(
          (row) => row.from === "verifying" && row.event === "restart",
        ),
      { purposes, transitions: await proof.transitions() },
    );
    proof.expect(
      "the fix turn sees the failure text in its prompt",
      turns.length === 3 &&
        turns[1]!.purpose === "fix" &&
        turns[1]!.prompt.includes(FAILURE) &&
        turns[1]!.prompt.includes("widgets.txt:1"),
      { purposes, fixPrompt: turns[1]?.prompt.slice(0, 2_000) ?? null },
    );
    proof.expect(
      "only the second fix turn sees the history of the file that failed twice",
      !turns[1]!.prompt.includes(REPEATED) &&
        turns[2]?.prompt.includes(
          `${REPEATED}\nwidgets.txt:\n${`- P1 at widgets.txt:1: ${FAILURE}\n`.repeat(2)}Patching`,
        ) === true,
      { purposes, fixPrompt: turns[2]?.prompt ?? null },
    );
    const report = JSON.parse(proof.closeoutReports()[0] ?? "{}") as {
      required?: { id: string; findings?: string[] }[];
    };
    const listed = report.required?.find((entry) => entry.id === "independent-review")?.findings;
    proof.expect(
      "list_checks lists the finding with its text and location",
      listed?.some((line) => line.includes(FAILURE) && line.includes("widgets.txt:1")) === true,
      report.required?.map((entry) => ({ id: entry.id, findings: entry.findings })) ?? null,
    );
    const log = await proof.originMainLog();
    proof.expect(
      "the fix commit is merged into origin main",
      log.includes("Count shelf b") && log.includes("Count widgets per shelf"),
      log,
    );
    proof.expect(
      "the item is merged, not failed",
      merged && (await proof.itemState()) === "merged",
      await proof.itemState(),
    );
  },
} satisfies Proof;
