import { join } from "node:path";
import { getConfirmedRemoteMerge, getItemPullRequest, listWorkItems } from "../../src/db";
import { fakePull } from "../../packages/plugin-github/src/github";
import { ACME_B, type Proof } from "./harness";

const MERGE_SHA = "b".repeat(40);

export default {
  covers: [
    "packages/plugin-github/src/github/pulls.ts",
    "src/loop/publish-change.ts",
    "src/loop/orchestrator.ts",
  ],
  summary:
    "A person merges the Paws pull request on GitHub while the merge lane publishes again and before the closed-PR list shows it; Paws opens no second pull request and finishes the item as merged through the original one. A second item whose head a merged pull request already carries opens none and ends merged through it.",
  ciPending: true,
  secondIssue: true,
  agent: (input) =>
    input.purpose === "implement"
      ? [{ type: "fs_write", path: join(input.worktree, "widgets.txt"), content: input.itemId }]
      : [],
  async run(proof) {
    await proof.delegate();
    await proof.waitFor(
      "the pull request is open and waits on CI",
      async () =>
        (await proof.itemState()) === "merge_queue" &&
        (await getItemPullRequest(proof.store, (await listWorkItems(proof.store))[0]!.id)) !== null,
    );
    const itemId = (await listWorkItems(proof.store))[0]!.id;
    const before = await getItemPullRequest(proof.store, itemId);
    const fake = proof.github.client.request.bind(proof.github.client);
    let used: ReturnType<typeof fakePull> | null = null;
    proof.github.client.request = async (request) => {
      if (/\/git\/ref\/heads\/paws\/acme-7/i.test(request.path)) {
        proof.github.merged.set(1, MERGE_SHA);
        proof.github.closed.add(1);
      }
      if (request.path.endsWith("/pulls/41")) return { status: 200, body: used };
      if (request.method !== "GET" || !request.path.includes("state=all")) return fake(request);
      const branch = new URL(request.path, "http://x").searchParams.get("head")?.split(":")[1];
      if (!branch || !/acme-8/i.test(branch)) return { status: 200, body: [] };
      const sha = Bun.spawnSync(["git", "-C", proof.github.origin, "rev-parse", branch]).stdout;
      const pull = { number: 41, branch, sha: `${sha}`.trim(), repository: "ACME/Widgets" };
      used = fakePull({ ...pull, merged: MERGE_SHA });
      return { status: 200, body: [used] };
    };
    proof.github.ci.pending = false;
    await proof.waitFor("ACME-7 ends merged", async () => (await proof.itemState()) === "merged");
    await proof.delegate(ACME_B);
    await proof.waitFor(
      "ACME-8 ends merged",
      async () => (await proof.itemState(ACME_B)) === "merged",
    );
    const second = (await listWorkItems(proof.store)).find((item) => item.id !== itemId)!.id;
    const fact = await getConfirmedRemoteMerge(proof.store, itemId);
    const after = await getItemPullRequest(proof.store, itemId);
    const first = await getConfirmedRemoteMerge(proof.store, second);
    const posts = proof.github.calls.filter((call) =>
      /POST \S+\/pulls$|\/merge$/.test(`${call.method} ${call.path}`),
    );
    proof.expect(
      "ACME-7 merged through its stored #1 and ACME-8 through #41, with one pull request opened and none squash-merged",
      posts.length === 1 &&
        (await getItemPullRequest(proof.store, second)) === null &&
        fact?.pullNumber === 1 &&
        fact.mergeSha === MERGE_SHA &&
        Bun.deepEquals(after, before) &&
        first?.pullNumber === 41 &&
        first.mergeSha === MERGE_SHA,
      { posts, fact, before, after, first, transitions: await proof.transitions() },
    );
  },
} satisfies Proof;
