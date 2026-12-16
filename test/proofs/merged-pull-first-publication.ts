import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { getConfirmedRemoteMerge, getItemPullRequest, listWorkItems } from "../../src/db";
import { type Proof } from "./harness";

const exec = promisify(execFile);
const MERGE_SHA = "c".repeat(40);

export default {
  covers: ["src/github/pulls.ts", "src/loop/orchestrator.ts"],
  summary:
    "When Paws first publishes an accepted head that a pull request on its branch already merged, it opens no pull request and reports the item merged through that pull request.",
  agent: (input) =>
    input.purpose === "implement"
      ? [{ type: "fs_write", path: join(input.worktree, "widgets.txt"), content: "12\n" }]
      : [],
  async run(proof) {
    const fake = proof.github.client.request.bind(proof.github.client);
    proof.github.client.request = async (request) => {
      const branch = new URL(request.path, "http://x").searchParams.get("head")?.split(":")[1];
      if (request.method !== "GET" || !request.path.includes("state=closed") || !branch)
        return fake(request);
      const { stdout } = await exec("git", [
        "-C",
        proof.github.origin,
        "rev-parse",
        `refs/heads/${branch}`,
      ]);
      return {
        status: 200,
        body: [
          {
            number: 41,
            state: "closed",
            merged_at: "2026-12-15T22:32:57Z",
            merge_commit_sha: MERGE_SHA,
            html_url: "https://github.com/acme/widgets/pull/41",
            head: { ref: branch, sha: stdout.trim() },
          },
        ],
      };
    };
    await proof.delegate();
    const merged = await proof.waitFor(
      "the item ends merged",
      async () => (await proof.itemState()) === "merged",
      120_000,
    );
    const itemId = (await listWorkItems(proof.store))[0]!.id;
    const fact = await getConfirmedRemoteMerge(proof.store, itemId);
    proof.expect(
      "the item merged through the pull request that already merged the head",
      merged && fact?.pullNumber === 41 && fact.mergeSha === MERGE_SHA,
      { fact, transitions: await proof.transitions() },
    );
    proof.expect(
      "no pull request is opened",
      !proof.github.calls.some((call) => call.method === "POST" && call.path.endsWith("/pulls")) &&
        (await getItemPullRequest(proof.store, itemId)) === null,
    );
    await proof.flushLinear();
    proof.expect(
      "Linear hears the item merged through #41",
      proof.linear.progress.some((activity) => activity.body.startsWith("Merged #41")),
    );
  },
} satisfies Proof;
