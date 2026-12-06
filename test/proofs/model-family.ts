import { AgentServiceError } from "../../src/core";
import { getRunProfileSteps, listWorkItems, syncSteps } from "../../src/db";
import { ACME, ACME_B, type Proof } from "./harness";

let newest = "gpt-6.2-sol";
let turns = 0;

export default {
  covers: ["src/loop/orchestrator.ts", "src/runner-models/index.ts"],
  summary: "Model families resolve from the catalog at run start and stay pinned across retries.",
  secondIssue: true,
  env: {
    PAWS_DEFAULT_IMPLEMENTER_AGENT: "codex",
    PAWS_DEFAULT_IMPLEMENTER_MODEL: "sol",
    PAWS_DEFAULT_IMPLEMENTER_EFFORT: "medium",
    PAWS_DEFAULT_REVIEWER_AGENT: "claude",
    PAWS_DEFAULT_REVIEWER_MODEL: "opus",
  },
  config: `[agents.defaults.implementer]
agent = "claude"
[agents.defaults.reviewer_fallback]
agent = "grok"
model = "fast"
`,
  modelCatalogs: () =>
    syncSteps(() => [
      { agent: "codex", models: [{ id: "gpt-6.2-sol" }, { id: newest }] },
      { agent: "claude", models: [{ id: "opus" }] },
      { agent: "grok", models: turns === 0 ? [] : [{ id: "grok-4-fast" }] },
    ]),
  agent(input) {
    if (input.purpose !== "implement") return [];
    turns++;
    if (turns === 1) newest = "gpt-6.3-sol";
    throw new AgentServiceError("Overloaded");
  },
  async run(proof) {
    await proof.delegate();
    await proof.waitFor("first issue retries", () => turns === 2);
    await proof.delegate(ACME_B);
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
      const item = (await listWorkItems(proof.store)).find(
        (row) => row.linearIssueId === issue.issueId,
      );
      const saved = (await proof.store.run((q) => getRunProfileSteps(q, item!.currentRunId!))) as {
        profiles: unknown;
        requestedModels: unknown;
      } | null;
      proof.expect(
        `${issue.identifier} stores the requested families and resolves the available fallback`,
        Bun.deepEquals(saved?.profiles, {
          implementer: { agent: "codex", model, effort: "medium" },
          reviewer: { agent: "claude", model: "opus" },
          reviewerFallback: { agent: "grok", model: "grok-4-fast" },
        }) &&
          Bun.deepEquals(saved?.requestedModels, {
            implementer: "sol",
            reviewerFallback: "fast",
          }),
        saved,
      );
    }
  },
} satisfies Proof;
