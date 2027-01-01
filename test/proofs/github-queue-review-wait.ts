import { deliverGitHub } from "../github-delivery";
import { listWorkItems, mergeWaitsSteps } from "../../src/db";
import defaultOrder from "./github-queue-default-order";
import { type Proof } from "./harness";

export default {
  covers: [
    "src/merge/orders.ts",
    "src/merge/wait.ts",
    "packages/plugin-github/src/github/merge-queue.ts",
  ],
  summary:
    "GitHub refuses to add the accepted pull request to its merge queue until a code owner reviews it: the item waits in the merge queue instead of failing, and the review event gets it queued and merged.",
  mergeQueue: true,
  agent: defaultOrder.agent,
  async run(proof) {
    const queue = proof.github.queue!;
    const deliver = (deliveryId: string, event: string, body: unknown) =>
      deliverGitHub(proof.store, { deliveryId, event, payload: JSON.stringify(body) }, Date.now());
    queue.refusal = "Pull request Waiting on code owner review from acme/widget-owners.";
    await proof.start();
    const refused = await proof.waitFor(
      "GitHub refuses to queue the pull request for a review",
      () => queue.enqueued.length > 0,
      120_000,
    );
    const waiting = await proof.waitFor(
      "the item shows the review wait",
      async () => {
        const [item] = await listWorkItems(proof.store);
        if (!item) return false;
        const wait = (await proof.store.run((q) => mergeWaitsSteps(q, [item.id]))).get(item.id);
        return (
          wait?.reason === "github_review" &&
          wait.line?.startsWith("Waiting for code owner review from acme/widget-owners.") === true
        );
      },
      30_000,
    );
    const transitions = await proof.transitions();
    proof.expect(
      "the refused item waits in the merge queue with the review reason and does not fail",
      refused &&
        waiting &&
        (await proof.itemState()) === "merge_queue" &&
        !transitions.some((transition) => transition.event === "work_failed"),
      { state: await proof.itemState(), transitions, enqueued: queue.enqueued },
    );
    queue.refusal = null;
    const head = queue.enqueued[0]!.head;
    await deliver("review-approved", "pull_request_review", {
      action: "submitted",
      review: { state: "approved" },
      pull_request: { number: 1, head: { sha: head } },
    });
    const queued = await proof.waitFor(
      "the review event gets the pull request queued",
      () => queue.isQueued(1),
      120_000,
    );
    queue.merge(1, "queue-merge-sha");
    await deliver("queue-merged", "merge_group", { action: "destroyed", reason: "merged" });
    const merged = await proof.waitFor(
      "the item is merged",
      async () => ["merged", "failed", "manual"].includes((await proof.itemState()) ?? ""),
      120_000,
    );
    proof.expect(
      "after the review the same head is queued and merges",
      queued &&
        merged &&
        (await proof.itemState()) === "merged" &&
        queue.enqueued.length === 2 &&
        queue.enqueued.every((entry) => entry.head === head),
      { state: await proof.itemState(), enqueued: queue.enqueued, calls: queue.calls },
    );
  },
} satisfies Proof;
