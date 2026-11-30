import { join } from "node:path";
import { type Proof } from "./harness";

const QUEUED = 'Required status check "lint, format, types, test, dashboard build" is queued.';

export default {
  covers: ["src/merge/advance.ts", "src/merge/merge-denied.ts", "src/github/merge.ts"],
  summary:
    "GitHub refuses the squash merge with 405 because a required check is still queued; Paws waits for CI on the same head and merges once it passes, without asking.",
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
    const fake = proof.github.client.request.bind(proof.github.client);
    const refused: string[] = [];
    proof.github.client.request = async (request) => {
      if (refused.length === 0 && request.method === "PUT" && request.path.endsWith("/merge")) {
        refused.push((request.body as { sha: string }).sha);
        proof.github.ci.pending = true;
        return {
          status: 405,
          body: { message: "Repository rule violations found", errors: [{ message: QUEUED }] },
        };
      }
      return fake(request);
    };
    await proof.delegate();
    await proof.waitFor("the head waits", async () => (await proof.itemState()) === "merge_queue");
    proof.expect(
      "age the Paws publication record",
      await proof.waitFor("publication is recorded", () => proof.ageCandidate()),
    );
    const waiting = await proof.waitFor(
      "GitHub refuses the merge while the check is queued",
      async () =>
        refused.length === 1 &&
        proof.github.calls.filter((call) => call.path === "/graphql").length >= 3 &&
        (await proof.itemState()) === "merge_queue",
      120_000,
    );
    proof.expect(
      "the refusal leaves the item waiting in the merge queue, not asking",
      waiting && proof.linear.questions.length === 0,
      { state: await proof.itemState(), questions: proof.linear.questions },
    );
    proof.github.ci.pending = false;
    const merged = await proof.waitFor(
      "the item is merged",
      async () =>
        ["merged", "failed", "manual", "awaiting_input"].includes((await proof.itemState()) ?? ""),
      120_000,
    );
    proof.expect(
      "the same head merges once the check passes",
      merged && (await proof.itemState()) === "merged" && proof.github.merged.get(1) === refused[0],
      { state: await proof.itemState(), refused, merged: [...proof.github.merged] },
    );
    proof.expect(
      "nobody was asked",
      proof.linear.questions.length === 0 &&
        proof.linear.progress.every((update) => update.kind !== "elicitation"),
      proof.linear.progress,
    );
  },
} satisfies Proof;
