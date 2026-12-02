import { join } from "node:path";
import { latestCandidateRisk, listWorkItemsByStates } from "../../src/db";
import type { Proof } from "./harness";

const POLICY = ".agents/closeout.yaml";

export default {
  covers: ["src/core/risk.ts", "src/loop/candidate-risk.ts"],
  summary: "A change to the Closeout policy alone records high risk and waits for approval.",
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
    await proof.delegate();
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
  },
} satisfies Proof;
