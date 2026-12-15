import { join } from "node:path";
import { type Proof } from "./harness";

const FAILURE = "posix_spawn 'git'";
let failing = true;

export default {
  covers: ["src/loop/hand-merges.ts", "src/db/remote-merges.ts"],
  summary:
    "A merge fails three times and Paws asks with Retry merge; a person merges the pull request on GitHub, and the next sweep finishes the item as merged and closes the question.",
  noCi: true,
  gitFault: (args, state) =>
    failing && state === "merge_queue" && args.join(" ") === "rev-parse refs/paws/upstream-main"
      ? FAILURE
      : null,
  agent: (input) =>
    input.purpose === "implement"
      ? [
          { type: "fs_write", path: join(input.worktree, "widgets.txt"), content: "12\n" },
          { type: "terminal", command: "git", args: ["add", "widgets.txt"], cwd: input.worktree },
          {
            type: "terminal",
            command: "git",
            args: ["commit", "-q", "-m", "Count widgets per shelf"],
            cwd: input.worktree,
          },
        ]
      : [],
  async run(proof) {
    failing = true;
    await proof.delegate();
    await proof.waitFor(
      "the item asks after repeated merge failures",
      async () => (await proof.itemState()) === "awaiting_input",
      120_000,
    );
    proof.expect(
      "Paws asks with Retry merge",
      proof.linear.questions.length === 1 &&
        JSON.stringify(proof.linear.questions[0]!.options) === JSON.stringify(["Retry merge"]),
      proof.linear.questions,
    );
    proof.expect(
      "a sweep before the hand merge changes nothing",
      (await proof.sweepHandMerges()).length === 0,
    );
    proof.github.merged.set(1, "a".repeat(40));
    const entered = await proof.sweepHandMerges();
    proof.expect("the sweep finds the hand merge", entered.length === 1, entered);
    const merged = await proof.waitFor(
      "the item is merged",
      async () => ["merged", "failed", "manual"].includes((await proof.itemState()) ?? ""),
      60_000,
    );
    await proof.flushLinear();
    const response = proof.linear.progress.find((activity) =>
      activity.body.startsWith("Merged #1"),
    );
    proof.expect(
      "the item ends merged with the final response, without another merge call",
      merged && (await proof.itemState()) === "merged" && response !== undefined,
      { state: await proof.itemState(), response },
    );
  },
} satisfies Proof;
