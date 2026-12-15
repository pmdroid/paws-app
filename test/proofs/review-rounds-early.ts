import { join } from "node:path";
import { eq } from "drizzle-orm";
import { getLinkAsk } from "../../src/db";
import { type FakeStep } from "../../src/acp/testing/script";
import { findOpenQuestion } from "../../src/questions";
import { seed } from "../pglite-fixtures";
import { runnerCheckout } from "../helpers";
import storedCandidate from "./mirrors-off-rulecheck";
import { ACME, type Proof } from "./harness";

const LOCATIONS = ["widgets.txt:1", "shelves.txt:1"];
const EARLY = "Rounds 2 and 1 each found new P1s, so the fixes aren't converging.";
let reviews = 0;
let commits = 0;

function commit(cwd: string): FakeStep[] {
  commits += 1;
  const git = (...args: string[]): FakeStep => ({ type: "terminal", command: "git", args, cwd });
  return [
    { type: "fs_write", path: join(cwd, "widgets.txt"), content: `shelf a: ${commits}\n` },
    { type: "fs_write", path: join(cwd, "shelves.txt"), content: `shelf b: ${commits}\n` },
    git("add", "-A"),
    git("-c", "user.name=Acme", "-c", "user.email=a@acme.test", "commit", "-qm", "Count"),
  ];
}

export default {
  covers: [
    "src/loop/orchestrator.ts",
    "src/loop/review-rounds.ts",
    "src/loop/closeout-recovery.ts",
    "src/questions/link-ask.ts",
  ],
  summary:
    "Rounds 1 and 2 each fail with a new P1, so Paws asks the review-rounds question with a round left; Allow more rounds runs exactly one more round, though the policy allows five.",
  publicUrl: "https://paws.example",
  restoreCandidateCommits: true,
  remoteExecution: storedCandidate.remoteExecution,
  files: {
    ".agents/skills/acme-review/SKILL.md":
      "---\nname: acme-review\ndescription: Acme review\n---\nReview the change.",
  },
  reviewer: {
    async review() {
      const location = LOCATIONS[Math.min(reviews++, 1)]!;
      return {
        session: "acme-review",
        model: "acme-review-model",
        provider: "acme",
        findings: [{ severity: "P1", location, explanation: "lost write.", evidence: "shelf" }],
      };
    },
  },
  policy: `specVersion: "0.1"
retry:
  maxFailedAttemptsPerItem: 5
  maxFailedReviewAttempts: 5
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
    await seed(proof.store, (q) =>
      q.orm.insert(q.t.workspaceUser).values({
        id: "lead",
        linearUserId: "acme-user",
        name: "Lea",
        email: "lea@example.test",
      }),
    );
    await proof.delegate();
    await seed(proof.store, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ delegatedBy: "acme-user" })
        .where(eq(q.t.workItem.linearIdentifier, ACME.identifier)),
    );
    const asked = async (title: string) => {
      const found = () => proof.linear.questions.some((ask) => ask.body.includes(title));
      if (!(await proof.waitFor(title, found, 120_000))) throw new Error(`Missing ${title}`);
      return (await findOpenQuestion(proof.store, ACME.sessionId))!;
    };
    const early = await asked("Review rounds aren't converging");
    const link = await getLinkAsk(proof.store, early.id);
    proof.expect(
      "the question comes after round 2 with a round left and names the reason",
      reviews === 2 &&
        link?.kind === "rounds" &&
        link.detail.includes(EARLY) &&
        link.rounds?.limit === 1,
      { reviews, detail: link?.detail, limit: link?.rounds?.limit },
    );
    const decision = await proof.decideLinkAsk({
      questionId: early.id,
      decision: "continue",
      actor: { workspaceId: "workspace", userId: "lead", name: "Lea" },
      answeredBy: "acme-user",
      note: null,
    });
    proof.expect("the person allows more rounds", decision === "answered", decision);
    const last = await asked("Review rounds ran out");
    proof.expect(
      "Allow more rounds runs exactly one more round, which repeats the P1, so no second early ask",
      reviews === 3 && (await getLinkAsk(proof.store, last.id))?.detail.includes(EARLY) === false,
      { reviews },
    );
  },
} satisfies Proof;
