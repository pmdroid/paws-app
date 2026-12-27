import mainMoved from "./main-moved";
import type { Proof } from "./harness";

export default {
  covers: ["packages/plugin-github/src/github/readiness.ts"],
  summary:
    "A failed Actions check that the base branch doesn't require doesn't start a CI fix turn: the pull request merges once the required check is green.",
  agent: mainMoved.agent,
  async run(proof) {
    proof.github.ci.required = ["ci"];
    proof.github.ci.failed = true;
    await proof.start();
    const merged = await proof.waitFor(
      "the pull request merges",
      async () =>
        ["merged", "failed", "manual", "awaiting_input"].includes((await proof.itemState()) ?? ""),
      120_000,
    );
    proof.expect(
      "the item merges with the unrequired check still failing",
      merged && (await proof.itemState()) === "merged" && proof.github.ci.failed,
      await proof.itemState(),
    );
    proof.expect(
      "no CI fix turn ran",
      proof.launches.length === 1,
      proof.launches.map((launch) => launch.purpose),
    );
    proof.expect(
      "nobody was asked",
      (await proof.questions()).length === 0,
      await proof.questions(),
    );
  },
} satisfies Proof;
