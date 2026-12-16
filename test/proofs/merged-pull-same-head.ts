import { join } from "node:path";
import { getConfirmedRemoteMerge, getItemPullRequest, listWorkItems } from "../../src/db";
import { type Proof } from "./harness";

const turns = new Map<string, number>();
const MERGE_SHA = "b".repeat(40);

export default {
  covers: ["src/github/pulls.ts", "src/loop/orchestrator.ts"],
  summary:
    "A person merges the Paws pull request on GitHub after the merge lane read it open and before it publishes again; Paws opens no second pull request and finishes the item as merged through the original one.",
  ciPending: true,
  agent: (input) =>
    input.purpose === "implement" &&
    turns.set(input.worktree, (turns.get(input.worktree) ?? 0) + 1).get(input.worktree) === 1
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
    let raced = false;
    proof.github.client.request = async (request) => {
      if (!raced && request.method === "GET" && request.path.includes("state=closed")) {
        raced = true;
        proof.github.merged.set(1, MERGE_SHA);
        proof.github.closed.add(1);
        return { status: 200, body: [] };
      }
      return fake(request);
    };
    proof.github.ci.pending = false;
    const merged = await proof.waitFor(
      "the item ends merged",
      async () => (await proof.itemState()) === "merged",
      120_000,
    );
    const posts = proof.github.calls.filter(
      (call) => call.method === "POST" && call.path.endsWith("/pulls"),
    );
    proof.expect("the hand merge landed between the lane's read and the publish", raced);
    proof.expect("no second pull request is opened for the head", posts.length === 1, posts);
    proof.expect(
      "the lane squash-merged nothing",
      !proof.github.calls.some((call) => call.method === "PUT" && call.path.endsWith("/merge")),
    );
    const fact = await getConfirmedRemoteMerge(proof.store, itemId);
    proof.expect(
      "the item merged through the original pull request and its merge commit",
      merged && fact?.pullNumber === 1 && fact.mergeSha === MERGE_SHA,
      { fact, transitions: await proof.transitions() },
    );
    const after = await getItemPullRequest(proof.store, itemId);
    proof.expect(
      "the stored pull request is unchanged",
      before?.pullNumber === 1 && Bun.deepEquals(after, before),
      { before, after },
    );
  },
} satisfies Proof;
