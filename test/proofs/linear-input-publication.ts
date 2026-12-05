import { join } from "node:path";
import type { Proof } from "./harness";

const path = ".paws-linear-inputs/x.png";
const refusal = ".paws-linear-inputs/ is Paws' attachment folder and can't be committed";

export default {
  covers: ["src/loop/orchestrator.ts", "src/acp/input-exclude.ts"],
  summary:
    "Paws returns a candidate that commits its Linear attachment folder before opening a PR.",
  agent: ({ purpose, worktree: cwd }) =>
    purpose === "implement"
      ? [
          { type: "write_file", path: join(cwd, path), content: "private input" },
          { type: "terminal", command: "git", args: ["add", "-f", path], cwd },
          {
            type: "terminal",
            command: "git",
            args: [
              "-c",
              "user.name=Paws",
              "-c",
              "user.email=paws@example.test",
              "commit",
              "-qm",
              "Include an input",
            ],
            cwd,
          },
        ]
      : [],
  async run(proof) {
    await proof.delegate();
    const returned = await proof.waitFor("the attachment refusal reaches the agent", () =>
      proof.launches.some(({ prompt }) => prompt.includes(refusal)),
    );
    proof.expect(
      "the candidate was returned before opening a PR",
      returned && proof.github.opened.length === 0,
      { state: await proof.itemState(), pulls: proof.github.opened },
    );
  },
} satisfies Proof;
