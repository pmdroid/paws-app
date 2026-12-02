import { join } from "node:path";
import { AgentServiceError } from "../../src/core";
import { getRunProfileSteps, listWorkItems, syncSteps } from "../../src/db";
import type { AgentModelCatalog } from "../../src/runner-models";
import { ACME, ACME_B, type Proof } from "./harness";

let newest = "gpt-6.2-sol";
let turns = 0;

function catalog(agent: AgentModelCatalog["agent"], ...ids: string[]): AgentModelCatalog {
  return {
    agent,
    models: ids.map((id) => ({
      id,
      name: id,
      longContext: false,
      efforts: null,
      defaultEffort: null,
    })),
    efforts: [],
    defaultModel: null,
    updatedAt: 0,
  };
}

export default {
  covers: ["src/loop/orchestrator.ts", "src/runner-models/index.ts"],
  summary: "Model families resolve from the catalog at run start and stay pinned across retries.",
  secondIssue: true,
  config: `[agents.defaults.implementer]
agent = "codex"
model = "sol"
[agents.defaults.reviewer]
agent = "claude"
model = "opus"
[agents.defaults.reviewer_fallback]
agent = "grok"
model = "fast"
`,
  modelCatalogs: () =>
    syncSteps(() => [
      catalog("codex", "gpt-6.2-sol", newest),
      catalog("claude", "opus"),
      catalog("grok", "grok-4-fast"),
    ]),
  agent(input) {
    if (input.purpose !== "implement") return [];
    turns++;
    if (turns === 1) {
      newest = "gpt-6.3-sol";
      throw new AgentServiceError("Overloaded");
    }
    const file = turns === 2 ? "widgets.txt" : "empty.txt";
    return [
      { type: "fs_write", path: join(input.worktree, file), content: "12\n" },
      { type: "terminal", command: "git", args: ["add", file], cwd: input.worktree },
      {
        type: "terminal",
        command: "git",
        args: ["commit", "-q", "-m", "Record shelf count"],
        cwd: input.worktree,
      },
    ];
  },
  async run(proof) {
    const snapshot = async (issueId: string) => {
      const item = (await listWorkItems(proof.store)).find((row) => row.linearIssueId === issueId);
      const runId = item?.currentRunId;
      return runId
        ? ((await proof.store.run((q) => getRunProfileSteps(q, runId))) as Record<
            string,
            unknown
          > | null)
        : null;
    };
    await proof.delegate();
    await proof.waitFor(
      "first issue merges after a retry",
      async () => (await proof.itemState()) === "merged",
    );
    await proof.delegate(ACME_B);
    await proof.waitFor(
      "second issue merges",
      async () => (await proof.itemState(ACME_B)) === "merged",
    );
    const models = proof.launches
      .filter((launch) => launch.purpose === "implement")
      .map((launch) => launch.profile?.model);
    proof.expect(
      "the retry keeps the original model and the next run uses the newer one",
      Bun.deepEquals(models, ["gpt-6.2-sol", "gpt-6.2-sol", "gpt-6.3-sol"]),
      models,
    );
    for (const [issue, model] of [
      [ACME, "gpt-6.2-sol"],
      [ACME_B, "gpt-6.3-sol"],
    ] as const) {
      const saved = await snapshot(issue.issueId);
      proof.expect(
        `${issue.identifier} stores the request and resolution`,
        Bun.deepEquals(saved?.["requestedModels"], {
          implementer: "sol",
          reviewerFallback: "fast",
        }) &&
          Bun.deepEquals(saved?.["profiles"], {
            implementer: { agent: "codex", model },
            reviewer: { agent: "claude", model: "opus" },
            reviewerFallback: { agent: "grok", model: "grok-4-fast" },
          }),
        saved,
      );
    }
  },
} satisfies Proof;
