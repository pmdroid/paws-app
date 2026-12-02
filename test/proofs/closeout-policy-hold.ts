import { getPolicyOutage } from "../../src/db";
import { findOpenQuestion } from "../../src/questions";
import { ACME, type Proof } from "./harness";
import happyPath from "./happy-path";

export default {
  covers: ["src/loop/policy-outage.ts", "src/loop/policy-block.ts", "src/scheduler/scheduler.ts"],
  summary:
    "A delegated issue waits for a usable Closeout policy on main, then starts automatically.",
  policy: null,
  agent: happyPath.agent,
  async run(proof) {
    const policyPath = ".agents/closeout.yaml";
    await proof.delegate();
    const outage = () => getPolicyOutage(proof.store, ACME.repository);
    const line =
      "item ACME-7 held: acme/widgets has no usable Closeout policy on main (no .agents/closeout.yaml on main); Paws starts it once main has one";
    const held = await proof.waitFor("the scheduler logs the hold", () =>
      proof.journal.includes(line),
    );
    const recorded = await outage();
    proof.expect(
      "the issue remains queued without a turn or question and the hold names the missing policy",
      held &&
        (await proof.itemState()) === "queued" &&
        (await proof.transitions()).length === 0 &&
        proof.launches.length === 0 &&
        (await findOpenQuestion(proof.store, ACME.sessionId)) === null &&
        recorded?.error === "no .agents/closeout.yaml on main",
      recorded,
    );
    await proof.pushToMain(policyPath, "items: [", "Add malformed policy");
    await proof.checkPolicyBlocks();
    const invalid = await outage();
    proof.expect(
      "the malformed policy keeps the hold open",
      invalid?.error !== recorded?.error && !!invalid,
      invalid,
    );
    await proof.pushToMain(policyPath, 'specVersion: "0.1"\nitems: []\n', "Fix policy");
    await proof.checkPolicyBlocks();
    proof.expect("the policy job ends the outage", (await outage()) === null);
    proof.expect(
      "the issue starts on the next scheduler pass",
      (await proof.waitFor(
        "the item to merge",
        async () => (await proof.itemState()) === "merged",
      )) && proof.launches.filter(({ purpose }) => purpose === "implement").length === 1,
      await proof.transitions(),
    );
  },
} satisfies Proof;
