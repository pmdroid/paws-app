import { FakeClock, JOB_KIND } from "../../src/core";
import { listJobs, mergeWaitsSteps } from "../../src/db";
import mainMoved from "./main-moved";
import type { Proof } from "./harness";

const ALLOWED_THOUGHTS =
  /^(Received your update\.|Starting on your request|@|.* commented on pull request|Main moved and)/;
const clock = new FakeClock(Date.now());

export default {
  covers: ["src/loop/activity-policy.ts", "src/loop/session-progress.ts"],
  summary: "After the pull request opens, a CI fix round posts no agent progress to the session.",
  ciPending: true,
  clock,
  agent: (input) => [
    { type: "post_update", text: `Counting the shelves (${input.purpose}).` },
    ...mainMoved.agent(input),
  ],
  async run(proof) {
    await proof.start();
    const opened = await proof.waitFor(
      "the pull request response is posted and the merge job parks for CI",
      async () => {
        const item = await proof.item();
        if (!item) return false;
        const wait = (await proof.store.run((q) => mergeWaitsSteps(q, [item.id]))).get(item.id);
        return (
          (await proof.itemState()) === "merge_queue" &&
          (await proof.posts()).some((update) => update.kind === "response") &&
          (await listJobs(proof.store)).some(
            (job) =>
              job.queue === JOB_KIND.merge &&
              job.status === "pending" &&
              (job.payload as { itemId: string }).itemId === item.id &&
              wait?.reason === "ci",
          )
        );
      },
    );
    proof.expect("the pull request opens", opened, await proof.itemState());
    clock.advance(120_000);
    await proof.flushPosts();
    const prResponse = (await proof.posts()).findIndex((update) => update.kind === "response");

    proof.github.ci.failed = true;
    proof.github.ci.pending = false;
    const fixing = await proof.waitFor("one CI fix turn starts", () => proof.launches.length >= 2);
    proof.expect("CI sends the item back once", fixing, proof.launches.length);
    proof.github.ci.failed = false;
    const merged = await proof.waitFor(
      "the fixed pull request merges",
      async () => (await proof.itemState()) === "merged",
      120_000,
    );
    proof.expect("the item merges", merged, await proof.itemState());

    const after = (await proof.posts()).slice(prResponse + 1);
    const leaked = after.filter(
      (update) =>
        update.kind === "action" ||
        (update.kind === "thought" && !ALLOWED_THOUGHTS.test(update.body)),
    );
    proof.expect("no agent progress after the pull request response", leaked.length === 0, leaked);
  },
} satisfies Proof;
