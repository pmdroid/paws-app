import { join } from "node:path";
import { type Proof } from "./harness";

export default {
  covers: [
    "packages/plugin-github/src/github/pulls.ts",
    "src/loop/publish-change.ts",
    "src/loop/nothing-to-publish.ts",
  ],
  summary:
    "GitHub refuses the pull request because the branch has no commits ahead of main; Paws asks once instead of retrying, and the answer completes the item without a pull request.",
  noCi: true,
  noCommitsAhead: true,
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
    await proof.start();
    const asked = await proof.waitFor(
      "Paws asks about the empty branch",
      async () => (await proof.itemState()) === "awaiting_input",
      120_000,
    );
    const branch = await proof.itemBranch();
    const question = (await proof.questions()).at(-1);
    proof.expect(
      "the question names the branch and offers both choices",
      asked &&
        question !== undefined &&
        question.body.includes(`\`${branch}\` has no commits ahead of main`) &&
        JSON.stringify(question.options) ===
          JSON.stringify(["Complete without a pull request", "Send back to the agent"]),
      question,
    );
    await proof.waitFor("no retry follows", () => false, 3_000);
    const posts = () =>
      proof.github.calls.filter((call) => call.method === "POST" && call.path.endsWith("/pulls"));
    proof.expect("the pull request was tried once", posts().length === 1, posts());
    await proof.answer("Complete without a pull request");
    const done = await proof.waitFor(
      "the item completes",
      async () => (await proof.itemState()) === "completed",
    );
    await proof.waitFor("queued posts are saved", () => false, 1_000);
    const transitions = await proof.transitions();
    proof.expect(
      "the item completed and was never merged",
      done &&
        transitions.at(-1)?.event === "answer_completed" &&
        !transitions.some((row) => row.to === "merged") &&
        proof.github.opened.length === 0,
      transitions,
    );
    const final = (await proof.posts()).at(-1);
    proof.expect(
      "the session got a final response and the issue is marked done",
      final?.kind === "response" &&
        final.body.startsWith("Completed without a pull request") &&
        proof.issueUpdates.some(
          ({ update }) => update.kind === "status" && update.status === "done",
        ),
      { final, issue: proof.issueUpdates },
    );
  },
} satisfies Proof;
