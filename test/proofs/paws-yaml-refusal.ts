import { join } from "node:path";
import { type FakeStep } from "../../src/acp/testing/script";
import { type Proof } from "./harness";

const PARSE_ERROR = '`.agents/paws.yaml` is invalid: /agents has unknown key "presets"';

function commit(worktree: string, content: string, message: string): FakeStep[] {
  const git = (...args: string[]): FakeStep => ({
    type: "terminal",
    command: "git",
    args: ["-c", "user.name=Acme Agent", "-c", "user.email=agent@acme.test", ...args],
    cwd: worktree,
  });
  return [
    { type: "fs_write", path: join(worktree, ".agents/paws.yaml"), content },
    git("add", ".agents/paws.yaml"),
    git("commit", "-q", "-m", message),
  ];
}

export default {
  covers: ["src/closeout-spec/facade.ts", "src/loop/orchestrator.ts", "src/merge/advance.ts"],
  summary:
    "The first turn adds an agents.presets block to .agents/paws.yaml, which Paws can't parse; Paws doesn't accept that head and sends the parser's message back, the fix turn removes the block, and the item merges.",
  agent: (input) =>
    ["implement", "fix"].includes(input.purpose)
      ? input.prompt.includes(PARSE_ERROR)
        ? commit(input.worktree, "version: 1\n", "Drop agents.presets")
        : commit(
            input.worktree,
            "version: 1\nagents:\n  presets:\n    small: {}\n",
            "Route small edits to the small preset",
          )
      : [],
  async run(proof) {
    await proof.delegate();
    const merged = await proof.waitFor(
      "the item is merged",
      async () =>
        ["merged", "failed", "manual", "cancelled"].includes((await proof.itemState()) ?? ""),
      120_000,
    );
    const turns = proof.launches.filter((launch) => ["implement", "fix"].includes(launch.purpose));
    proof.expect(
      "the head with the unknown key is sent back with the parser's message",
      turns.length === 2 &&
        !turns[0]!.prompt.includes(PARSE_ERROR) &&
        turns[1]!.purpose === "fix" &&
        turns[1]!.prompt.includes(PARSE_ERROR),
      { purposes: turns.map((turn) => turn.purpose), fix: turns[1]?.prompt.slice(0, 2_000) },
    );
    const log = await proof.originMainLog();
    proof.expect(
      "main gets the fixed file, and the item merges",
      merged && (await proof.itemState()) === "merged" && log.includes("Drop agents.presets"),
      { state: await proof.itemState(), log },
    );
  },
} satisfies Proof;
