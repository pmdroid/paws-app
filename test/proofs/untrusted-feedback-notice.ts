import { acceptGitHubDelivery } from "../../src/loop";
import { reviewer } from "../linked-reviewers";
import { type Proof } from "./harness";
import mainMoved from "./main-moved";

const asked = "Rename the shelf counter before this merges.";

export default {
  ...mainMoved,
  covers: ["src/loop/untrusted-feedback.ts", "src/db/untrusted-feedback.ts"],
  summary:
    "An unlinked author requests changes: Paws posts one Linear issue comment quoting it and starts no agent turn.",
  mergeQueue: true,
  async run(proof) {
    await proof.delegate();
    const queued = await proof.waitFor(
      "the pull request waits on CI",
      async () => (await proof.itemState()) === "merge_queue" && proof.github.opened.length === 1,
    );
    if (!queued) throw new Error(`The pull request did not reach the merge queue.`);
    const launches = proof.launches.length;
    const review = async (id: number) =>
      acceptGitHubDelivery(
        proof.store,
        {
          deliveryId: `outsider-review-${id}`,
          event: "pull_request_review",
          payload: JSON.stringify({
            action: "submitted",
            repository: { id: 11, owner: { login: "acme" }, name: "widgets" },
            pull_request: { number: 1, head: { ref: await proof.itemBranch(), repo: { id: 11 } } },
            review: { id, state: "changes_requested", body: asked, user: reviewer("outsider") },
          }),
        },
        Date.now(),
        {
          appId: async () => null,
          appLogin: () => null,
          ignoredComments: () => ({ bots: [], markers: [] }),
          repositoryPermission: async () => "write",
        },
      );
    await review(31);
    await review(31);
    await review(32);
    await proof.waitFor("the issue comment is posted", () => proof.linear.issueComments.size > 0);
    await proof.flushLinear();
    const comments = [...proof.linear.issueComments.values()].map(({ body }) => body);
    proof.expect(
      "One issue comment names the author, quotes the request and links Settings › Account",
      comments.length === 1 &&
        comments[0]!.includes("**outsider** reviewed acme/widgets#1") &&
        comments[0]!.includes(`> ${asked}`) &&
        comments[0]!.includes("/dashboard/settings/account)"),
      comments,
    );
    proof.expect(
      "No agent turn starts and the item stays in the merge queue",
      proof.launches.length === launches && (await proof.itemState()) === "merge_queue",
      { launches: proof.launches.length, state: await proof.itemState() },
    );
  },
} satisfies Proof;
