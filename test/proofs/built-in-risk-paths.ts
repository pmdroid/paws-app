import { join } from "node:path";
import {
  getLinkAsk,
  latestCandidateRisk,
  listWorkItemsByStates,
  listWorkspaceAudit,
} from "../../src/db";
import { pawsAnswererId } from "../../src/questions";
import { addTestMember } from "../saved-work-item";
import { STARTER, type Proof } from "./harness";

const POLICY = ".agents/closeout.yaml";

export default {
  covers: [
    "src/core/risk.ts",
    "src/loop/candidate-risk.ts",
    "src/loop/link-ask.ts",
    "src/loop/risk-approval.ts",
  ],
  summary:
    "A change to the Closeout policy alone records high risk and waits for an authorized approval in Paws.",
  publicUrl: "https://paws.example.test",
  agent: (input) =>
    input.purpose === "implement"
      ? [
          {
            type: "fs_write",
            path: join(input.worktree, POLICY),
            content: 'specVersion: "0.1"\nitems: []\n',
          },
          {
            type: "terminal",
            command: "git",
            args: ["commit", "-qam", "Update the Closeout policy"],
            cwd: input.worktree,
          },
        ]
      : [],
  async run(proof) {
    await proof.start();
    const waiting = await proof.waitFor(
      "the published candidate waits for approval",
      async () =>
        (await proof.itemState()) === "awaiting_input" && proof.github.opened.length === 1,
    );
    const [item] = await listWorkItemsByStates(proof.store, ["awaiting_input"]);
    const risk = item && (await latestCandidateRisk(proof.store, item.id));
    proof.expect("Only the policy is high-risk", Bun.deepEquals(risk?.paths, [POLICY]), risk);
    const mergeRequested = proof.github.calls.some(
      (call) => call.method === "PUT" && call.path.endsWith("/merge"),
    );
    proof.expect("Approval blocks the merge request", waiting && !mergeRequested);
    const question = await proof.openQuestion();
    if (!question || !risk) throw new Error("Missing risk ask");
    proof.expect(
      "The ask names the waiting head",
      (await getLinkAsk(proof.store, question.id))?.headCommit === risk.head,
      question.options,
    );
    const other = { ...STARTER, userId: "other-user", name: "Other" };
    await addTestMember(proof.store, other.userId);
    const refused = await proof.decide("approve", { actor: other });
    const audit = await listWorkspaceAudit(proof.store, STARTER.workspaceId, Date.now() + 1);
    proof.expect(
      "An unauthorized approval is refused and audited, and the ask stays open",
      refused === "forbidden" &&
        (await getLinkAsk(proof.store, question.id))?.closedAt === null &&
        (await proof.openQuestion())?.id === question.id &&
        audit.entries.some(
          (row) => row.action === "decision.refused" && row.actorId === other.userId,
        ),
      { refused, entries: audit.entries },
    );
    await proof.decide("approve");
    const decided = await getLinkAsk(proof.store, question.id);
    proof.expect(
      "The starter approves exactly the waiting head",
      decided?.decision === "approve" &&
        decided.headCommit === risk.head &&
        decided.decidedBy === pawsAnswererId(STARTER.userId),
      decided,
    );
    proof.expect(
      "The approved candidate merges",
      await proof.waitFor(
        "the approved candidate to merge",
        async () => (await proof.itemState()) === "merged",
      ),
    );
  },
} satisfies Proof;
