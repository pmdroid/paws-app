import { join } from "node:path";
import { getLinkAsk } from "../../src/db";
import { runnerCheckout } from "../helpers";
import storedCandidate from "./mirrors-off-rulecheck";
import { type Proof } from "./harness";

const REASON = "The diff is 1,200 lines, too big to converge in review.";
const lines = (count: number) =>
  Array.from({ length: count }, (_, index) => `grant ${index}`).join("\n") + "\n";
let [reviews, commits] = [0, 0];

const commit = (cwd: string): ReturnType<Proof["agent"]> => [
  { type: "fs_write", path: join(cwd, "widgets.txt"), content: `shelf: ${++commits}\n` },
  { type: "fs_write", path: join(cwd, "admission.txt"), content: lines(1198) },
  { type: "fs_write", path: join(cwd, "snapshot.json"), content: lines(30_000) },
  { type: "terminal", command: "git", args: ["add", "-A"], cwd },
  {
    type: "terminal",
    command: "git",
    args: ["-c", "user.name=A", "-c", "user.email=a@acme.test", "commit", "-qm", "Count"],
    cwd,
  },
];

export default {
  covers: ["src/loop/review-rounds.ts", "src/loop/orchestrator.ts", "src/loop/narrow-back.ts"],
  summary:
    "A first failed review on a 1,200-line diff asks at once with Split recommended, also without a public address, without counting a 30,000-line path marked -diff; after Allow more rounds the next failed round on the same diff starts a fix round.",
  restoreCandidateCommits: true,
  remoteExecution: storedCandidate.remoteExecution,
  files: {
    "widgets.txt": "shelf: 0\n",
    ".gitattributes": "snapshot.json -diff\n",
    ".agents/skills/acme-review/SKILL.md":
      "---\nname: acme-review\ndescription: Acme review\n---\nReview the change.",
  },
  reviewer: {
    review: async () => ({
      session: "acme-review",
      model: "acme-review-model",
      provider: "acme",
      findings:
        ++reviews <= 2
          ? [
              {
                severity: "P1",
                location: "widgets.txt:1",
                explanation: "lost write.",
                evidence: "shelf",
              },
            ]
          : [],
    }),
  },
  policy: `specVersion: "0.1"
retry:
  maxFailedAttemptsPerItem: 5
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
      ? commit(runnerCheckout(process.env.PAWS_HOME!, input.itemId))
      : [],
  async run(proof) {
    await proof.start();
    await proof.waitFor("the size question", async () => (await proof.openQuestion()) !== null);
    const question = (await proof.openQuestion())!;
    const ask = (await getLinkAsk(proof.store, question.id))!;
    proof.expect(
      "the first failed review asks for size with Split recommended, before any fix round",
      reviews === 1 &&
        commits === 1 &&
        ask.kind === "rounds" &&
        ask.link === "" &&
        ask.rounds?.recommendSplit === REASON &&
        ask.detail.includes(`Recommended: split. ${REASON}`) &&
        question.options[0] === "Split the issue",
      { reviews, commits, detail: ask.detail, options: question.options },
    );
    await proof.decide("continue");
    await proof.waitFor(
      "the item ends",
      async () =>
        ["merged", "failed", "manual", "awaiting_input"].includes((await proof.itemState()) ?? ""),
      120_000,
    );
    proof.expect(
      "after Allow more rounds the second failed review starts a fix round and the third passes",
      (await proof.itemState()) === "merged" &&
        reviews === 3 &&
        commits === 3 &&
        (await proof.questions()).length === 1,
      { state: await proof.itemState(), reviews, commits },
    );
  },
} satisfies Proof;
