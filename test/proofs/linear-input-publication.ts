import { join } from "node:path";
import type { FakeStep } from "../../src/acp/testing/script";
import type { Proof } from "./harness";

const path = ".paws-linear-inputs/x.png";
const legacy = ".paws-linear-inputs/legacy.png";
const refusal = ".paws-linear-inputs/ is Paws' attachment folder and can't be committed";

export default {
  covers: ["src/loop/orchestrator.ts", "src/acp/input-exclude.ts"],
  summary:
    "Paws refuses a new Linear attachment and publishes a follow-up that removes a tracked attachment.",
  files: { [legacy]: "tracked on main" },
  agent: ({ purpose, prompt, worktree: cwd }) => {
    const git = (...args: string[]): FakeStep => ({ type: "terminal", command: "git", args, cwd });
    const commit = (title: string) =>
      git("-c", "user.name=Paws", "-c", "user.email=paws@example.test", "commit", "-qm", title);
    if (prompt.includes(refusal))
      return [git("rm", "-f", "--", path, legacy), commit("Remove attachment files")];
    return purpose === "implement"
      ? [
          { type: "write_file", path: join(cwd, path), content: "private input" },
          git("add", "-f", path),
          commit("Include an input"),
        ]
      : [];
  },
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
    const merged = await proof.waitFor(
      "the attachment cleanup merges",
      async () => (await proof.itemState()) === "merged",
    );
    const files = await proof.originMainFiles();
    proof.expect(
      "main no longer contains either attachment",
      merged && !files.includes(path) && !files.includes(legacy),
      files,
    );
  },
} satisfies Proof;
