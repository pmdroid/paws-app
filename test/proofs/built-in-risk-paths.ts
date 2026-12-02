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
          { type: "terminal", command: "git", args: ["add", POLICY], cwd: input.worktree },
          {
            type: "terminal",
            command: "git",
            args: ["commit", "-q", "-m", "Update the Closeout policy"],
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
    proof.expect(
      "the Closeout policy is the only high-risk path",
      risk?.tier === "high" && risk.paths.length === 1 && risk.paths[0] === POLICY,
      risk,
    );
    const merges = proof.github.calls.filter(
      (call) => call.method === "PUT" && call.path.endsWith("/merge"),
    );
    proof.expect(
      "the candidate waits before GitHub receives a merge request",
      waiting && merges.length === 0,
      {
        state: await proof.itemState(),
        merges,
      },
    );
  },
} satisfies Proof;
