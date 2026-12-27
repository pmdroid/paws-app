import { join } from "node:path";
import { type Proof } from "./harness";

export default {
  covers: [
    "src/db/commands.ts",
    "src/db/stop-response.ts",
    "src/execution-controls/**",
    "src/loop/orchestrator.ts",
  ],
  summary:
    "A stop from the Paws page while the pull request waits in the merge queue ends the item, tells the issue's tracker once, closes the pull request and merges nothing.",
  ciPending: true,
  agent: (input) => [
    { type: "fs_write", path: join(input.worktree, "widgets.txt"), content: "12\n" },
  ],
  async run(proof) {
    await proof.start();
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
    const updatesBefore = proof.issueUpdates.length;
    await proof.stopFromPaws();
    await proof.waitFor(
      "the stop is applied",
      async () => (await proof.itemState()) === "cancelled" && proof.github.closed.size === 1,
      15_000,
    );
    await proof.waitFor("queued posts are saved", () => false, 1_000);
    proof.expect(
      "the stop ends the item",
      (await proof.itemState()) === "cancelled",
      await proof.itemState(),
    );
    const statuses = proof.issueUpdates
      .slice(updatesBefore)
      .flatMap(({ update }) => (update.kind === "status" ? [update.status] : []));
    proof.expect(
      "the tracker hears once that the work was cancelled",
      Bun.deepEquals(statuses, ["cancelled"]),
      statuses,
    );
    const closes = proof.github.calls.filter((call) => call.method === "PATCH");
    proof.expect(
      "the pull request is closed once",
      closes.length === 1 && proof.github.closed.size === 1,
      closes,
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
