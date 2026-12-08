import { type Proof } from "./harness";
import mainMoved from "./main-moved";

export default {
  ...mainMoved,
  covers: ["src/loop/outside-push.ts"],
  summary: "Only a synchronize delivery from the base repository posts an outside-push thought.",
  async run(proof) {
    await proof.delegate();
    const queued = await proof.waitFor(
      "the PR waits for CI",
      async () => (await proof.itemState()) === "merge_queue",
    );
    const branch = await proof.itemBranch();
    proof.expect(
      "the item has a branch and is waiting to merge",
      queued && Boolean(branch),
      branch,
    );
    if (!queued || !branch) return;

    for (const [sender, repo, sha] of [
      ["deleted-head", null, "a"],
      ["fork-head", { id: 2 }, "b"],
      ["same-repo", { id: 1 }, "c"],
    ] as const) {
      await proof.deliverGitHub("pull_request", {
        action: "synchronize",
        repository: { id: 1, name: "widgets", owner: { login: "acme" } },
        pull_request: { head: { ref: branch, sha: sha.repeat(40), repo } },
        sender: { login: sender, type: "User" },
      });
    }

    await proof.flushLinear();
    const thoughts = proof.linear.progress
      .filter((entry) => entry.kind === "thought" && entry.body.includes(` pushed to ${branch};`))
      .map((entry) => entry.body);
    proof.expect(
      "the session receives only the same-repository push thought",
      thoughts.length === 1 && thoughts[0]?.startsWith("same-repo pushed to ") === true,
      thoughts,
    );
  },
} satisfies Proof;
