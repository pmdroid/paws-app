import { agentsYaml } from "../fixture-agents";
import { join } from "node:path";
import { latestCandidateRisk, listWorkItems } from "../../src/db";
import { parseRepositoryConfig } from "../../src/repository-config";
import type { Proof } from "./harness";

const GUIDE = "docs/guide.md";

export default {
  covers: ["src/loop/candidate-risk.ts", "src/repository-config/resolve.ts"],
  summary:
    "A change matching the repository's paws.yaml merge.high_risk_paths merges without asking anyone, because the list only decides about routing and checks.",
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
    await proof.waitFor("the change merges or waits", async () =>
      ["merged", "failed", "awaiting_input"].includes((await proof.itemState()) ?? ""),
    );
    const [item] = await listWorkItems(proof.store);
    const risk = item && (await latestCandidateRisk(proof.store, item.id));
    proof.expect(
      "The paws.yaml glob gives nobody a file to approve",
      risk?.tier === "normal" && risk.paths.length === 0,
      risk,
    );
    proof.expect(
      "The change merges without a question",
      (await proof.itemState()) === "merged" && (await proof.openQuestion()) === null,
      await proof.itemState(),
    );
  },
} satisfies Proof;
