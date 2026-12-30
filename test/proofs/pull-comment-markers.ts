import { deliverGitHub } from "../github-delivery";
import { JOB_KIND } from "../../src/core";
import { listJobs, openItemIdForPullSteps } from "../../src/db";
import { repositoryCommentFilter } from "../../src/loop";
import { setJournalSink } from "../../src/journal";
import { parseRepositoryConfig } from "../../src/repository-config";
import { reviewer } from "../linked-reviewers";
import { type Proof } from "./harness";
import mainMoved from "./main-moved";

const MARKER = "<!-- autoapprove-status -->";
const FEEDBACK = "Please explain why approval skipped the shelf count.";

export default {
  ...mainMoved,
  covers: ["src/loop/pull-comments.ts", "src/loop/pull-reviews.ts"],
  summary:
    "Paws skips unlinked authors, unlisted bots and marked status comments, then restarts for a linked member who can push.",
  mergeQueue: true,
  async run(proof) {
    const request = proof.github.client.request;
    proof.github.client.request = (input) =>
      input.method === "POST" && input.path.endsWith("/reactions")
        ? Promise.resolve({ status: 201, body: { id: 1 } })
        : request(input);
    await proof.start();
    const queued = await proof.waitFor(
      "the pull request is open and waiting on CI",
      async () =>
        (await proof.itemState()) === "merge_queue" &&
        (await proof.store.run((q) => openItemIdForPullSteps(q, "acme", "widgets", 1))) !== null,
    );
    if (!queued) throw new Error("The pull request never became ready for feedback");
    await proof.linkReviewers(["reviewer"]);
    const journal: string[] = [];
    const restore = setJournalSink((line) => journal.push(line));
    const permissions: string[] = [];
    const filter = {
      appId: async () => null,
      appLogin: () => null,
      ignoredComments: repositoryCommentFilter(async () =>
        parseRepositoryConfig(`version: 1\nmerge:\n  ignore_comment_markers: ["${MARKER}"]\n`),
      ),
      repositoryPermission: async (_: string, login: string) => (
        permissions.push(login),
        "write" as const
      ),
      commentWait: async () => ({ quietMs: 0, maxMs: 0 }),
    };
    const send = (id: number, login: string, body: string, association: string, app?: number) =>
      deliverGitHub(
        proof.store,
        {
          deliveryId: `comment-${id}`,
          event: "issue_comment",
          payload: JSON.stringify({
            action: "created",
            repository: { owner: { login: "acme" }, name: "widgets" },
            issue: { number: 1, pull_request: {} },
            comment: {
              id,
              user: reviewer(login),
              author_association: association,
              body,
              performed_via_github_app: app === undefined ? null : { id: app },
            },
          }),
        },
        Date.now(),
        filter,
      );
    const hasCommentJob = async () =>
      (await listJobs(proof.store)).some((job) => job.queue === JOB_KIND.pullComments);
    await send(21, "status[bot]", `${MARKER}\nApproved`, "NONE");
    await send(22, "status-service", `${MARKER}\nApp status`, "MEMBER", 55);
    proof.expect("Marked bot and App comments queue no feedback", !(await hasCommentJob()));
    await send(25, "visitor", "Untrusted conversation feedback.", "NONE");
    await deliverGitHub(
      proof.store,
      {
        deliveryId: "visitor-review",
        event: "pull_request_review",
        payload: JSON.stringify({
          action: "submitted",
          repository: { id: 11, owner: { login: "acme" }, name: "widgets" },
          pull_request: { number: 1, head: { ref: await proof.itemBranch(), repo: { id: 11 } } },
          review: {
            id: 26,
            state: "changes_requested",
            author_association: "OWNER",
            user: reviewer("visitor"),
            body: "Untrusted review feedback.",
          },
        }),
      },
      Date.now(),
      filter,
    );
    restore();
    const jobs = await listJobs(proof.store);
    proof.expect(
      "The visitor's comment and changes request leave the item in the merge queue without feedback jobs",
      !jobs.some(
        (job) => job.queue === JOB_KIND.pullComments || job.queue === JOB_KIND.pullReview,
      ) && (await proof.itemState()) === "merge_queue",
    );
    proof.expect(
      "Each dropped author is journaled, and only the linked member's permission is read",
      journal.filter((line) => line.includes("untrusted author visitor (GitHub id")).length === 2 &&
        journal.some((line) => line.includes("linked false, permission none")) &&
        permissions.length === 0,
      journal,
    );
    await send(23, "reviewer", `> ${MARKER}\n> Approved\n\n${FEEDBACK}`, "MEMBER");
    const restarted =
      (await hasCommentJob()) &&
      (await proof.waitFor("the next turn receives the quote-reply", () =>
        proof.launches.slice(1).some(({ prompt }) => prompt.includes(FEEDBACK)),
      ));
    proof.expect(
      "The linked member's quote-reply reaches the feedback turn",
      restarted && permissions.join() === "reviewer",
      permissions,
    );
  },
} satisfies Proof;
