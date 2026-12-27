import { join } from "node:path";
import { type Proof } from "./harness";

const PARSE_ERROR = '`.agents/paws.yaml` is invalid: /agents has unknown key "models"';

export default {
  covers: ["src/closeout-spec/facade.ts", "src/loop/orchestrator.ts", "src/merge/advance.ts"],
  summary:
    "The first turn adds an agents.models block to .agents/paws.yaml, which Paws can't parse; Paws sends the parser's message back, the fix turn removes the block, and the item merges.",
  agent: (input) => {
    if (!["implement", "fix"].includes(input.purpose)) return [];
    const fixed = input.prompt.includes(PARSE_ERROR);
    const git = (...args: string[]) => ({
      type: "terminal" as const,
      command: "git",
      args: ["-c", "user.name=Acme Agent", "-c", "user.email=agent@acme.test", ...args],
      cwd: input.worktree,
    });
    const content = fixed ? "version: 1\n" : "version: 1\nagents:\n  models:\n    small: {}\n";
    return [
      { type: "fs_write", path: join(input.worktree, ".agents/paws.yaml"), content },
      git("add", ".agents/paws.yaml"),
      git("commit", "-qm", fixed ? "Drop agents.models" : "Add agents.models"),
    ];
  },
  async run(proof) {
    await proof.start();
    await proof.waitFor("merged", async () => (await proof.itemState()) === "merged", 120_000);
    const told = proof.launches
      .filter((launch) => ["implement", "fix"].includes(launch.purpose))
      .map((launch) => launch.prompt.includes(PARSE_ERROR));
    proof.expect("the second turn gets the parser's message", `${told}` === "false,true", told);
    const log = await proof.originMainLog();
    proof.expect("only the fixed file merges", log.includes("Drop agents.models"), log);
  },
} satisfies Proof;
