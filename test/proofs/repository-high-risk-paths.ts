import { agentsYaml } from "../fixture-agents";
import { join } from "node:path";
import { latestCandidateRisk, listWorkItemsByStates } from "../../src/db";
import { parseRepositoryConfig } from "../../src/repository-config";
import type { Proof } from "./harness";

const GUIDE = "docs/guide.md";

export default {
  covers: ["src/loop/orchestrator.ts", "src/repository-config/resolve.ts"],
  summary:
    "A change matching the repository's paws.yaml merge.high_risk_paths records high risk and waits for approval.",
  publicUrl: "https://paws.example.test",
  readRepositoryConfig: async () =>
    parseRepositoryConfig(`${agentsYaml()}merge:\n  high_risk_paths: [docs/**]\n`),
  agent: (input) =>
    input.purpose === "implement"
      ? [
          { type: "fs_write", path: join(input.worktree, GUIDE), content: "# Guide\n" },
          { type: "terminal", command: "git", args: ["add", GUIDE], cwd: input.worktree },
          {
            type: "terminal",
            command: "git",
            args: ["commit", "-qm", "Add the guide"],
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
    proof.expect(
      "The paws.yaml glob makes the guide high-risk",
      risk?.tier === "high" && Bun.deepEquals(risk.paths, [GUIDE]),
      risk,
    );
    const mergeRequested = proof.github.calls.some(
      (call) => call.method === "PUT" && call.path.endsWith("/merge"),
    );
    proof.expect("Approval blocks the merge request", waiting && !mergeRequested);
  },
} satisfies Proof;
