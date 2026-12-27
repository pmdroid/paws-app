import { latestCandidateRisk, listWorkItemsByStates } from "../../src/db";
import { type Proof } from "./harness";
import builtInRisk from "./built-in-risk-paths";

export default {
  covers: ["src/merge/advance.ts", "src/merge/mergeable.ts", "src/merge/step.ts"],
  summary:
    "A high-risk pull request with red CI goes back to the agent first, and Paws asks for risk approval only once CI is green.",
  publicUrl: builtInRisk.publicUrl,
  agent: builtInRisk.agent,
  async run(proof) {
    proof.github.ci.failed = true;
    await proof.start();
    const fixing = await proof.waitFor("a CI fix turn starts", () => proof.launches.length > 1);
    proof.expect(
      "Red CI starts a fix turn before anyone is asked",
      fixing &&
        proof.launches.length === 2 &&
        (await proof.openQuestion()) === null &&
        !proof.github.calls.some((call) => call.method === "PUT" && call.path.endsWith("/merge")),
      proof.launches.map((launch) => launch.purpose),
    );
    proof.github.ci.failed = false;
    const waiting = await proof.waitFor(
      "the green candidate waits for approval",
      async () => (await proof.itemState()) === "awaiting_input",
      120_000,
    );
    const [item] = await listWorkItemsByStates(proof.store, ["awaiting_input"]);
    const risk = item && (await latestCandidateRisk(proof.store, item.id));
    const question = await proof.openQuestion();
    proof.expect(
      "Green CI asks for risk approval once, after the fix",
      waiting && risk !== undefined && question !== null && proof.launches.length === 2,
      { risk, launches: proof.launches.map((launch) => launch.purpose) },
    );
    if (!risk) throw new Error("Missing risk ask");
    await proof.decide("approve");
    proof.expect(
      "The approved candidate merges",
      await proof.waitFor(
        "the approved candidate to merge",
        async () => (await proof.itemState()) === "merged",
      ),
    );
  },
} satisfies Proof;
