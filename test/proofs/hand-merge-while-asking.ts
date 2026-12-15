import { type Proof } from "./harness";
import repeated from "./merge-repeated-failure";

export default {
  ...repeated,
  covers: ["src/loop/hand-merges.ts", "src/db/remote-merges.ts"],
  summary:
    "A merge fails three times and Paws asks with Retry merge; a person merges the pull request on GitHub, and the next sweep finishes the item as merged and closes the question.",
  async run(proof) {
    await proof.delegate();
    await proof.waitFor(
      "the item asks after repeated merge failures",
      async () => (await proof.itemState()) === "awaiting_input",
      120_000,
    );
    proof.expect(
      "a sweep before the hand merge changes nothing",
      (await proof.sweepHandMerges()).length === 0,
    );
    proof.github.merged.set(1, "a".repeat(40));
    proof.expect("the sweep finds the hand merge", (await proof.sweepHandMerges()).length === 1);
    await proof.waitFor(
      "the item is merged",
      async () => (await proof.itemState()) === "merged",
      60_000,
    );
    await proof.flushLinear();
    const response = proof.linear.progress.find((activity) =>
      activity.body.startsWith("Merged #1"),
    );
    proof.expect(
      "the item ends merged with the final response",
      (await proof.itemState()) === "merged" && response !== undefined,
      { state: await proof.itemState(), response },
    );
  },
} satisfies Proof;
