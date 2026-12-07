import { JOB_KIND } from "../../src/core";
import { listJobs, openItemIdForPullSteps } from "../../src/db";
import { acceptGitHubDelivery, repositoryCommentFilter } from "../../src/loop";
import { parseRepositoryConfig } from "../../src/repository-config";
import { type Proof } from "./harness";
import mainMoved from "./main-moved";

const MARKER = "<!-- autoapprove-status -->";
const FEEDBACK = "Please explain why approval skipped the shelf count.";

export default {
  ...mainMoved,
  covers: ["src/loop/pull-comments.ts"],
  summary: "Paws skips marked bot and App comments and restarts for a human quote-reply.",
  mergeQueue: true,
  async run(proof) {
    const request = proof.github.client.request;
    proof.github.client.request = (input) =>
      input.method === "POST" && input.path.endsWith("/reactions")
        ? Promise.resolve({ status: 201, body: { id: 1 } })
        : request(input);
    await proof.delegate();
    const queued = await proof.waitFor(
      "the pull request is open and waiting on CI",
      async () =>
        (await proof.itemState()) === "merge_queue" &&
        (await proof.store.run((q) => openItemIdForPullSteps(q, "acme", "widgets", 1))) !== null,
    );
    if (!queued) throw new Error("The pull request never became ready for feedback");
    const send = (id: number, login: string, body: string, app?: number) =>
      acceptGitHubDelivery(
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
              user: { login },
              body,
              performed_via_github_app: app === undefined ? null : { id: app },
            },
          }),
        },
        Date.now(),
        {
          appId: async () => null,
          appLogin: () => null,
          ignoredComments: repositoryCommentFilter(async () =>
            parseRepositoryConfig(`version: 1\nmerge:\n  ignore_comment_markers: ["${MARKER}"]\n`),
          ),
          commentWait: () => ({ quietMs: 0, maxMs: 0 }),
        },
      );
    const hasCommentJob = async () =>
      (await listJobs(proof.store)).some((job) => job.queue === JOB_KIND.pullComments);
    await send(21, "status[bot]", `${MARKER}\nApproved`);
    await send(22, "status-service", `${MARKER}\nApp status`, 55);
    proof.expect("Marked bot and App comments queue no feedback", !(await hasCommentJob()));
    await send(23, "reviewer", `> ${MARKER}\n> Approved\n\n${FEEDBACK}`);
    const restarted =
      (await hasCommentJob()) &&
      (await proof.waitFor("the next turn receives the quote-reply", () =>
        proof.launches.slice(1).some(({ prompt }) => prompt.includes(FEEDBACK)),
      ));
    proof.expect("The human quote-reply reaches the feedback turn", restarted);
  },
} satisfies Proof;
