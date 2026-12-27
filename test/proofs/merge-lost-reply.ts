import { getConfirmedRemoteMerge, listWorkItemsByStates } from "../../src/db";
import { widgetAgent } from "./fixtures/widget-agent";
import type { Proof } from "./harness";

export default {
  covers: ["src/loop/hand-merges.ts", "src/loop/merge-jobs.ts", "src/merge/**"],
  summary: "The host merges the change but loses the reply. Paws reconciles the same SHA once.",
  noCi: true,
  agent: widgetAgent,
  async run(proof) {
    const { client, merged } = proof.github;
    const send = client.request.bind(client);
    let lost: string | undefined;
    client.request = async (request) => {
      const result = await send(request);
      if (request.method === "PUT" && request.path.endsWith("/pulls/1/merge") && !lost) {
        lost = merged.get(1);
        throw new Error("Merge reply lost after commit");
      }
      return result;
    };
    await proof.delegate();
    await proof.waitFor("the candidate is published", () => proof.ageCandidate());
    await proof.waitFor("the host commits and loses the reply", async () => !!lost);
    await proof.sweepHandMerges();
    await proof.waitFor(
      "Paws reconciles the merge",
      async () => (await proof.itemState()) === "merged",
      120_000,
    );
    await proof.sweepHandMerges();
    await proof.flushLinear();
    const [item] = await listWorkItemsByStates(proof.store, ["merged"]);
    const recorded = item && (await getConfirmedRemoteMerge(proof.store, item.id));
    const sent = proof.github.calls.filter(
      (call) => call.method === "PUT" && call.path.endsWith("/pulls/1/merge"),
    );
    const announcements = proof.linear.progress.filter((entry) =>
      entry.body.startsWith("Merged #1"),
    );
    proof.expect(
      "one remote merge and one pull request produced the recorded commit",
      !!lost &&
        recorded?.mergeSha === lost &&
        sent.length === 1 &&
        proof.github.opened.length === 1,
      { lost, recorded, requests: sent.length, pulls: proof.github.opened.length },
    );
    proof.expect("one final merge notification", announcements.length === 1, announcements);
  },
} satisfies Proof;
