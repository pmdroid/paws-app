import { join } from "node:path";
import { type Proof } from "./harness";

const rebasePrompts: string[] = [];

export default {
  covers: [
    "src/merge/advance.ts",
    "src/merge/merge-denied.ts",
    "packages/plugin-github/src/github/merge.ts",
  ],
  summary:
    "GitHub refuses the squash merge with 405 because the pull request has merge conflicts; Paws sends the item back to its agent to rebase, with one merge-conflict thought and no question.",
  agent: (input) => {
    if (input.purpose !== "implement") return [];
    if (input.prompt.includes("no longer rebases cleanly")) {
      rebasePrompts.push(input.prompt);
      return [];
    }
    return [
      { type: "fs_write", path: join(input.worktree, "widgets.txt"), content: "12\n" },
      { type: "terminal", command: "git", args: ["add", "widgets.txt"], cwd: input.worktree },
      {
        type: "terminal",
        command: "git",
        args: ["commit", "-q", "-m", "Count widgets per shelf"],
        cwd: input.worktree,
      },
    ];
  },
  async run(proof) {
    const fake = proof.github.client.request.bind(proof.github.client);
    const refused: string[] = [];
    proof.github.client.request = async (request) => {
      if (refused.length === 0 && request.method === "PUT" && request.path.endsWith("/merge")) {
        refused.push((request.body as { sha: string }).sha);
        return { status: 405, body: { message: "Pull Request has merge conflicts" } };
      }
      return fake(request);
    };
    await proof.start();
    await proof.waitFor("the head waits", async () => (await proof.itemState()) === "merge_queue");
    proof.github.ci.pending = false;
    const thoughts = async () =>
      (await proof.posts()).filter(
        (entry) => entry.kind === "thought" && entry.body.startsWith("Main moved and #"),
      );
    const returned = await proof.waitFor(
      "the refused item goes back to its agent to rebase",
      async () => refused.length === 1 && rebasePrompts.length > 0 && (await thoughts()).length > 0,
      120_000,
    );
    proof.expect(
      "GitHub's conflict refusal sends the item back to rebase with one merge-conflict thought",
      returned && (await thoughts()).length === 1,
      { refused, rebasePrompts: rebasePrompts.length, thoughts: await thoughts() },
    );
    proof.expect(
      "nobody was asked",
      (await proof.questions()).length === 0 &&
        (await proof.posts()).every((update) => update.kind !== "elicitation"),
      await proof.posts(),
    );
  },
} satisfies Proof;
