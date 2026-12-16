import { join } from "node:path";
import { getConfirmedRemoteMerge, getItemPullRequest, listWorkItems } from "../../src/db";
import { type Proof } from "./harness";

const MERGE_SHA = "b".repeat(40);

export default {
  covers: ["src/github/pulls.ts", "src/loop/orchestrator.ts"],
  summary:
    "A person merges the Paws pull request on GitHub while the merge lane publishes again and before the closed-PR list shows it; Paws opens no second pull request and finishes the item as merged through the original one.",
  ciPending: true,
  agent: (input) =>
    input.purpose === "implement"
      ? [{ type: "fs_write", path: join(input.worktree, "widgets.txt"), content: "12\n" }]
      : [],
  async run(proof) {
    await proof.delegate();
    await proof.waitFor(
      "the pull request is open and waits on CI",
      async () => (await proof.itemState()) === "merge_queue" && proof.github.opened.length === 1,
    );
    const itemId = (await listWorkItems(proof.store))[0]!.id;
    const before = await getItemPullRequest(proof.store, itemId);
    const fake = proof.github.client.request.bind(proof.github.client);
    proof.github.client.request = async (request) => {
      if (request.method !== "GET" || !request.path.includes("state=closed")) return fake(request);
      proof.github.merged.set(1, MERGE_SHA);
      proof.github.closed.add(1);
      return { status: 200, body: [] };
    };
    proof.github.ci.pending = false;
    await proof.waitFor("the item ends merged", async () => (await proof.itemState()) === "merged");
    const fact = await getConfirmedRemoteMerge(proof.store, itemId);
    const after = await getItemPullRequest(proof.store, itemId);
    const posts = proof.github.calls.filter(
      (call) => call.method === "POST" && call.path.endsWith("/pulls"),
    );
    proof.expect(
      "no second pull request is opened and nothing is squash-merged",
      posts.length === 1 && !proof.github.calls.some((call) => call.path.endsWith("/merge")),
      posts,
    );
    proof.expect(
      "the item merged through the original pull request, which stays stored",
      fact?.pullNumber === 1 && fact.mergeSha === MERGE_SHA && Bun.deepEquals(after, before),
      { fact, before, after, transitions: await proof.transitions() },
    );
  },
} satisfies Proof;
