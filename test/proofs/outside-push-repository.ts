import { listOutbox } from "../../src/db";
import { ACME, type Proof } from "./harness";
import mainMoved from "./main-moved";

export default {
  ...mainMoved,
  covers: ["src/loop/outside-push.ts"],
  summary: "Only a synchronize delivery from the base repository queues an outside-push thought.",
  async run(proof) {
    await proof.delegate();
    const queued = await proof.waitFor(
      "the published PR waits for CI",
      async () =>
        (await proof.itemState()) === "merge_queue" &&
        proof.github.calls.some((call) => call.path === "/graphql"),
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

    const thoughts = (await listOutbox(proof.store, ACME.sessionId)).filter(
      (entry) => entry.op === "activity" && entry.idempotencyKey.startsWith("outside-push:"),
    );
    proof.expect(
      "only the same-repository push queues a session thought",
      thoughts.length === 1 && thoughts[0]?.idempotencyKey.endsWith(`:${"c".repeat(40)}`) === true,
      thoughts.map((entry) => entry.payload),
    );
  },
} satisfies Proof;
