import { listOutbox } from "../../src/db";
import { acceptGitHubDelivery } from "../../src/loop";
import { untrustedFeedbackCommentBody } from "../../src/loop/untrusted-feedback";
import { reviewer } from "../linked-reviewers";
import { type Proof } from "./harness";
import mainMoved from "./main-moved";

const asked = "Rename the shelf counter before this merges.";

export default {
  ...mainMoved,
  covers: ["src/loop/untrusted-feedback.ts", "src/db/untrusted-feedback.ts"],
  summary:
    "An unlinked author requests changes: Paws records one notice quoting it and starts no agent turn.",
  mergeQueue: true,
  async run(proof) {
    await proof.start();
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
    const notices = async () =>
      (await listOutbox(proof.store)).filter(
        (row) => row.op === "linear.untrusted_feedback_comment",
      );
    await proof.waitFor("the notice is recorded", async () => (await notices()).length > 0);
    const feedback = await proof.store.run((q) =>
      q.all(q.orm.select().from(q.t.untrustedPullFeedback)),
    );
    const comments = (await notices()).map((row) => {
      const { feedbackId, reason } = row.payload as {
        feedbackId: string;
        reason: Parameters<typeof untrustedFeedbackCommentBody>[1];
      };
      return untrustedFeedbackCommentBody(
        feedback.find(({ id }) => id === feedbackId)! as Parameters<
          typeof untrustedFeedbackCommentBody
        >[0],
        reason,
        "https://paws.example",
      );
    });
    proof.expect(
      "One notice names the author, quotes the request and links Settings › Account",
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
