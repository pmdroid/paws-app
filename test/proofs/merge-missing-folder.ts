import { join } from "node:path";
import { FakeClock } from "../../src/core";
import { type Proof } from "./harness";

const clock = new FakeClock(Date.now());

const FAILURE = "working folder /paws/missing-mirror is missing";
let failures = 0;

export default {
  covers: ["src/github/git.ts", "src/loop/orchestrator.ts"],
  summary:
    "A merge attempt fails three times because its git working folder is missing; Paws retries the merge job without asking, and the item merges.",
  noCi: true,
  clock,
  gitFault: (args, state) => {
    if (
      failures >= 3 ||
      state !== "merge_queue" ||
      args.join(" ") !== "rev-parse refs/paws/upstream-main"
    )
      return null;
    failures += 1;
    return FAILURE;
  },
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
    failures = 0;
    const merging = async () => {
      const state = await proof.itemState();
      if (state === "merge_queue") clock.advance(10_000);
      return state;
    };
    await proof.delegate();
    proof.expect(
      "the merge job fails three times with the missing folder",
      await proof.waitFor(
        "three missing-folder failures",
        async () => (await merging()) !== null && failures >= 3,
        120_000,
      ),
      { failures },
    );
    proof.expect(
      "age the Paws publication record",
      await proof.waitFor("publication is recorded", () => proof.ageCandidate()),
    );
    const settled = await proof.waitFor(
      "the item settles",
      async () =>
        ["merged", "failed", "manual", "awaiting_input"].includes((await merging()) ?? ""),
      120_000,
    );
    proof.expect(
      "the retried merge job merges without asking",
      settled && (await proof.itemState()) === "merged" && proof.linear.questions.length === 0,
      { state: await proof.itemState(), questions: proof.linear.questions, failures },
    );
  },
} satisfies Proof;
