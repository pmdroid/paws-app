import { join } from "node:path";
import { ACME, type Proof } from "./harness";

export default {
  covers: [
    "src/db/commands.ts",
    "src/db/stop-response.ts",
    "src/execution-controls/**",
    "packages/plugin-linear/src/linear/administration.ts",
    "src/loop/orchestrator.ts",
  ],
  summary:
    "A Linear stop while the pull request waits in the merge queue pauses the item and leaves the issue status and the pull request as they were. A prompt sent just before the stop gets one reply in the session instead of being dropped.",
  ciPending: true,
  agent: (input) => [
    { type: "fs_write", path: join(input.worktree, "widgets.txt"), content: "12\n" },
  ],
  async run(proof) {
    await proof.delegate();
    const queued = await proof.waitFor(
      "the pull request is open and the item waits in the merge queue",
      async () =>
        (await proof.itemState()) === "merge_queue" && proof.github.calls.some(isOpenPull),
    );
    proof.expect(
      "the item reaches the merge queue with an open PR",
      queued,
      await proof.itemState(),
    );
    const statusesBefore = proof.linear.statuses.length;
    const sentAt = Date.now();
    await proof.stopInLinear();
    await proof.waitFor(
      "the stop is applied",
      async () => (await proof.itemState()) === "paused",
      15_000,
    );
    await proof.waitFor("queued Linear activity is delivered", () => false, 1_000);
    proof.expect(
      "the stop pauses the item",
      (await proof.itemState()) === "paused",
      await proof.itemState(),
    );
    await proof.answerInLinear("Rename the helper", undefined, undefined, sentAt);
    const replies = proof.linear.progress.filter((update) =>
      update.body?.startsWith("Paws couldn't deliver this message: the session was stopped."),
    );
    proof.expect(
      "a prompt sent before the stop gets one reply and the item stays paused",
      replies.length === 1 && (await proof.itemState()) === "paused",
      { replies, state: await proof.itemState() },
    );
    const changes = proof.linear.statuses.slice(statusesBefore);
    proof.expect(
      "the Linear issue status stays as it was",
      changes.length === 0 && proof.linear.issueStateTypes.get(ACME.issueId) !== "canceled",
      changes,
    );
    const pullWrites = proof.github.calls.filter(
      (call) => call.method === "PATCH" || call.path.endsWith("/comments"),
    );
    proof.expect(
      "the pull request stays open with no close or comment",
      pullWrites.length === 0 && proof.github.closed.size === 0,
      pullWrites,
    );
    proof.expect(
      "nothing merges",
      !proof.github.calls.some((call) => call.method === "PUT"),
      proof.github.calls.filter((call) => call.method === "PUT"),
    );
  },
} satisfies Proof;

function isOpenPull(call: { method: string; path: string; outcome: string }) {
  return call.method === "POST" && call.path.endsWith("/pulls") && call.outcome === "201";
}
