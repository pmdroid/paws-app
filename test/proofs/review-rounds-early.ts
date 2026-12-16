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
const LINES = [1, 2, 3, 4, 5, 5];
const THIRD = "Rounds 3 and 2 each found new P1s, so the fixes aren't converging.";
let [reviews, commits] = [0, 0];

const commit = (cwd: string): FakeStep[] => [
  { type: "fs_write", path: join(cwd, "widgets.txt"), content: `${++commits}\n`.repeat(6) },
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
    "Two failed rounds with new P1s ask early; Allow more rounds runs exactly one more round; a fresh P1 in that round asks again; Rethink starts a new streak.",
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
  fix_rounds_per_item: 1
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
    const found = (title: string) =>
      proof.linear.questions.filter((ask) => ask.body.includes(title)).length;
    const asked = async (title: string, seen = found(title)) => {
      await proof.waitFor(title, () => found(title) > seen, 120_000);
      const { id } = (await findOpenQuestion(proof.store, ACME.sessionId))!;
      return (await getLinkAsk(proof.store, id))!;
    };
    const answer = async (questionId: string, decision: "continue" | "rethink", next: string) => {
      const seen = found(next);
      await proof.decideLinkAsk({
        questionId,
        decision,
        actor: { workspaceId: "workspace", userId: "lead", name: "Lea" },
        answeredBy: "acme-user",
        note: null,
      });
      return asked(next, seen);
    };
    const early = await asked(EARLY);
    proof.expect(
      "the question comes after round 2 with rounds left and its title and detail name the reason",
      reviews === 2 &&
        early.detail.includes(EARLY) &&
        early.title.startsWith("The fixes on") &&
        early.rounds?.early === 2,
      { reviews, title: early.title, detail: early.detail },
    );
    const third = await answer(early.questionId, "continue", THIRD);
    proof.expect(
      "Allow more rounds runs exactly one round, and its fresh P1 asks early again",
      reviews === 3 && third.rounds?.early === 3,
      { reviews, rounds: third.rounds },
    );
    const again = await answer(third.questionId, "rethink", EARLY);
    proof.expect(
      "after Rethink on an early question, round 4's new P1 alone doesn't ask; round 5 does",
      reviews === 5 && again.rounds?.early === 2,
      { reviews, rounds: again.rounds },
    );
    const last = await answer(again.questionId, "continue", "Review rounds ran out");
    proof.expect(
      "the granted round repeats the P1, so Paws asks without an early reason instead of restarting",
      reviews === 6 && last.rounds?.early === undefined && !last.detail.includes("each found new"),
      { reviews, rounds: last.rounds },
    );
  },
} satisfies Proof;
