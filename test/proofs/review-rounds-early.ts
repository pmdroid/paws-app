import { join } from "node:path";
import { eq } from "drizzle-orm";
import { getLinkAsk } from "../../src/db";
import { type FakeStep } from "../../src/acp/testing/script";
import { findOpenQuestion } from "../../src/questions";
import { seed } from "../pglite-fixtures";
import { runnerCheckout } from "../helpers";
import storedCandidate from "./mirrors-off-rulecheck";
import { ACME, type Proof } from "./harness";

const P1 = { severity: "P1", explanation: "lost write.", evidence: "shelf" } as const;
const EARLY = "Rounds 2 and 1 each found new P1s, so the fixes aren't converging.";
const SKILL = "---\nname: acme-review\ndescription: Acme review\n---\nReview the change.";
const LEAD = { id: "lead", linearUserId: "acme-user", name: "Lea", email: "lea@example.test" };
const LINES = [1, 2, 2, 1, 2];
let [reviews, commits] = [0, 0];

const commit = (cwd: string): FakeStep[] => [
  { type: "fs_write", path: join(cwd, "widgets.txt"), content: `${++commits}\n${commits}\n` },
  {
    type: "terminal",
    command: "git",
    args: ["-c", "user.name=A", "-c", "user.email=a@acme.test", "commit", "-qam", "Count"],
    cwd,
  },
];

export default {
  covers: ["src/loop/review-rounds.ts", "src/loop/orchestrator.ts", "src/questions/link-ask.ts"],
  summary:
    "Two failed rounds with new P1s ask early; Allow more rounds runs exactly one more round; Rethink starts a new streak.",
  publicUrl: "https://paws.example",
  restoreCandidateCommits: true,
  remoteExecution: storedCandidate.remoteExecution,
  files: { "widgets.txt": "shelf: 0\n", ".agents/skills/acme-review/SKILL.md": SKILL },
  reviewer: {
    review: async () => ({
      session: "acme-review",
      model: "acme-review-model",
      provider: "acme",
      findings: [{ ...P1, location: `widgets.txt:${LINES[reviews++] ?? 9}` }],
    }),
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
    await seed(proof.store, (q) => q.orm.insert(q.t.workspaceUser).values(LEAD));
    await proof.delegate();
    await seed(proof.store, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ delegatedBy: "acme-user" })
        .where(eq(q.t.workItem.linearIdentifier, ACME.identifier)),
    );
    const asked = async (title: string) => {
      const found = () => proof.linear.questions.filter((ask) => ask.body.includes(title)).length;
      const seen = found();
      await proof.waitFor(title, () => found() > seen, 120_000);
      const { id } = (await findOpenQuestion(proof.store, ACME.sessionId))!;
      return (await getLinkAsk(proof.store, id))!;
    };
    const early = await asked(EARLY);
    proof.expect(
      "the question comes after round 2 with a round left and names the reason",
      reviews === 2 && early.detail.includes(EARLY) && early.rounds?.limit === 1,
      { reviews, detail: early.detail },
    );
    await proof.decideLinkAsk({
      questionId: early.questionId,
      decision: "continue",
      actor: { workspaceId: "workspace", userId: "lead", name: "Lea" },
      answeredBy: "acme-user",
      note: null,
    });
    const last = await asked("Review rounds ran out");
    proof.expect(
      "Allow more rounds runs exactly one more round, which repeats the P1, so no second early ask",
      reviews === 3 && !last.detail.includes(EARLY),
      { reviews },
    );
    await proof.decideLinkAsk({
      questionId: last.questionId,
      decision: "rethink",
      actor: { workspaceId: "workspace", userId: "lead", name: "Lea" },
      answeredBy: "acme-user",
      note: null,
    });
    const again = await asked(EARLY);
    proof.expect(
      "after Rethink, round 4's new P1 alone doesn't ask; rounds 4 and 5 start a new streak",
      reviews === 5 && again.questionId !== early.questionId,
      { reviews, detail: again.detail },
    );
  },
} satisfies Proof;
