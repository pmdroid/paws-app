import { AgentServiceError } from "../../src/core";
import { getRunProfileSteps, syncSteps } from "../../src/db";
import { ACME, ACME_B, type Proof } from "./harness";

let newest = "gpt-6.2-sol";
let turns = 0;

export default {
  covers: ["src/loop/orchestrator.ts", "src/runner-models/index.ts"],
  summary: "Model families resolve from the catalog at run start and stay pinned across retries.",
  agents: {
    implementer: { agent: "codex", model: "sol", effort: "medium" },
    reviewer: { agent: "claude", model: "opus" },
  },
  modelCatalogs: () =>
    syncSteps(() => [
      { agent: "codex", models: [{ id: "gpt-6.2-sol" }, { id: newest }] },
      { agent: "claude", models: [{ id: "opus" }] },
    ]),
  agent(input) {
    if (input.purpose !== "implement") return [];
    turns++;
    if (turns === 1) newest = "gpt-6.3-sol";
    throw new AgentServiceError("Overloaded");
  },
  async run(proof) {
    await proof.start();
    await proof.waitFor("first issue retries", () => turns === 2);
    await proof.start(ACME_B);
    await proof.waitFor("second issue starts", () => turns === 3);
    const models = proof.launches
      .filter((launch) => launch.purpose === "implement")
      .map((launch) => launch.profile?.model);
    proof.expect(
      "the retry keeps the original implementer and the next run uses the newer one",
      Bun.deepEquals(models, ["gpt-6.2-sol", "gpt-6.2-sol", "gpt-6.3-sol"]),
      models,
    );
    for (const [issue, model] of [
      [ACME, "gpt-6.2-sol"],
      [ACME_B, "gpt-6.3-sol"],
    ] as const) {
      const item = await proof.item(issue);
      const saved = (await proof.store.run((q) => getRunProfileSteps(q, item!.currentRunId!))) as {
        profiles: unknown;
        requestedModels: unknown;
      } | null;
      proof.expect(
        `${issue.identifier} stores the requested families`,
        Bun.deepEquals(saved?.profiles, {
          implementer: { agent: "codex", model, effort: "medium", provider: "openai" },
          reviewer: { agent: "claude", model: "opus", provider: "anthropic" },
        }) &&
          Bun.deepEquals(saved?.requestedModels, {
            implementer: "sol",
          }),
        saved,
      );
    }
  },
} satisfies Proof;
