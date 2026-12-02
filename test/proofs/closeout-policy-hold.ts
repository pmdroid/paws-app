import { getPolicyOutage } from "../../src/db";
import { setJournalSink } from "../../src/journal";
import { findOpenQuestion } from "../../src/questions";
import { ACME, type Proof } from "./harness";
import happyPath from "./happy-path";

export default {
  covers: ["src/loop/policy-outage.ts", "src/loop/policy-block.ts", "src/scheduler/scheduler.ts"],
  summary: "A queued issue starts once main has a usable Closeout policy.",
  policy: null,
  agent: happyPath.agent,
  async run(proof) {
    const policyPath = ".agents/closeout.yaml";
    await proof.delegate();
    const outage = () => getPolicyOutage(proof.store, ACME.repository);
    const line =
      "item ACME-7 held: acme/widgets has no usable Closeout policy on main (no .agents/closeout.yaml on main); Paws starts it once main has one";
    let logged = false;
    const restore = setJournalSink((entry) => (logged ||= entry === line));
    const held = await proof.waitFor("the hold is logged", () => logged).finally(restore);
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
    const error = (await outage())?.error;
    proof.expect("the malformed policy updates the hold", !!error && error !== recorded?.error);
    await proof.pushToMain(policyPath, 'specVersion: "0.1"\nitems: []\n', "Fix policy");
    await proof.checkPolicyBlocks();
    proof.expect("the policy job ends the outage", (await outage()) === null);
    const merged = await proof.waitFor("merge", async () => (await proof.itemState()) === "merged");
    proof.expect("the item starts once and merges", merged && proof.launches.length === 1);
  },
} satisfies Proof;
