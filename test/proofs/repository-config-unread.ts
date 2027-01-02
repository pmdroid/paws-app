import { agentsYaml } from "../fixture-agents";
import { FakeClock } from "../../src/core";
import { getPolicyOutage } from "../../src/db";
import { readMirrorRepositoryConfig } from "../../src/repository-config";
import { ACME, ACME_B, type Proof } from "./harness";

const clock = new FakeClock(Date.now());
let stalled = true;
let failures = 0;

export default {
  covers: ["src/loop/orchestrator.ts", "src/loop/policy-outage.ts"],
  summary: "A slow Git call on the mirror makes work wait, and never asks about the settings.",
  clock,
  repositoryConfig: null,
  readRepositoryConfig: async (mirror, commit, signal) => {
    if (stalled) {
      failures++;
      throw new Error("Git took too long to answer.");
    }
    return readMirrorRepositoryConfig(mirror, undefined, commit, signal);
  },
  agent: () => [],
  async run(proof) {
    const calm = async () =>
      (await proof.questions()).length === 0 &&
      (await getPolicyOutage(proof.store, ACME.repository)) === null;
    await proof.pushToMain(".agents/paws.yaml", agentsYaml(), "Add repository config");
    await proof.start();
    const waits = await proof.waitFor("the issue shows its wait", async () =>
      (await proof.posts()).some(({ body }) => body.includes("Could not read `.agents/paws.yaml`")),
    );
    proof.expect(
      "a read that fails keeps the issue queued with a visible wait and no question",
      waits &&
        failures > 0 &&
        proof.launches.length === 0 &&
        (await proof.itemState()) === "queued" &&
        (await calm()),
      { failures, posts: await proof.posts() },
    );

    stalled = false;
    clock.advance(61_000);
    proof.expect(
      "the next read that works starts the issue",
      (await proof.waitFor("the first turn", () => proof.launches.length === 1)) && (await calm()),
    );

    // Why: A merge would move main, and the copy counts for one commit only.
    await proof.cancelIssue();
    await proof.waitFor(
      "the first issue stops",
      async () => (await proof.itemState()) === "cancelled",
    );
    stalled = true;
    const before = failures;
    await proof.start(ACME_B);
    proof.expect(
      "the last copy for the same main commit starts the next issue while reads fail",
      (await proof.waitFor("the second turn", () => proof.launches.length === 2)) &&
        failures > before &&
        (await calm()),
      { failures, before },
    );
  },
} satisfies Proof;
