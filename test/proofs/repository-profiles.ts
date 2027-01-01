import { agentsYaml } from "../fixture-agents";
import type { AgentProfiles } from "../../src/config";
import { AgentServiceError } from "../../src/core";
import { getRunProfileSteps, syncSteps } from "../../src/db";
import { parseRepositoryConfig } from "../../src/repository-config";
import { seed } from "../pglite-fixtures";
import { workspaceWithRunners } from "../runner-slot-fixture";
import type { TestIssue } from "../start-work";
import { ACME, ACME_B, type Proof } from "./harness";

const initial = "a".repeat(40);
const updated = "b".repeat(40);
const PROVIDERS: Record<string, string> = { codex: "openai", claude: "anthropic" };
const named: Record<string, AgentProfiles> = {
  [initial]: {
    implementer: { agent: "codex", model: "gpt-6.2-sol", effort: "high" },
    reviewer: { agent: "claude", model: "opus", effort: "high" },
  },
  [updated]: {
    implementer: { agent: "claude", model: "opus", effort: "high" },
    reviewer: { agent: "codex", model: "gpt-6.2-sol", effort: "high" },
  },
};
// Each run records the provider that serves the agent the file names.
const saved = ({ implementer, reviewer }: AgentProfiles) => ({
  implementer: { ...implementer, provider: PROVIDERS[implementer.agent] },
  reviewer: { ...reviewer, provider: PROVIDERS[reviewer.agent] },
});
let reads = 0;
let turns = 0;
let commit = initial;
let runnerId: string;

export default {
  covers: ["src/repository-config/**", "src/runner-models/index.ts", "src/loop/orchestrator.ts"],
  summary:
    "The agents of a trusted paws.yaml survive a retry, and the next issue takes those of the updated file.",
  itemRunners: (_q, _id, profile) =>
    syncSteps(() => ({
      repository: ACME.repository,
      agent: profile.agent,
      agentLabel: profile.agent,
      model: profile.model ?? null,
      runners: [{ id: runnerId, name: "test", rejection: null, hostConfig: null }],
    })),
  readRepositoryConfig: async () => {
    reads++;
    return { ...parseRepositoryConfig(agentsYaml(named[commit])), mainCommit: commit };
  },
  agent(input) {
    if (input.purpose !== "implement") return [];
    turns++;
    commit = updated;
    throw new AgentServiceError("Overloaded");
  },
  async run(proof) {
    const { pair } = await workspaceWithRunners(proof.store);
    runnerId = await pair("test");
    await seed(proof.store, (q) => q.orm.delete(q.t.workspaceRepository));
    const snapshot = async (issue: TestIssue) => {
      const runId = (await proof.item(issue))?.currentRunId;
      return runId
        ? ((await proof.store.run((q) => getRunProfileSteps(q, runId))) as Record<
            string,
            unknown
          > | null)
        : null;
    };
    const fromRepository = { implementer: "repository", reviewer: "repository" };
    await proof.start();
    await proof.waitFor("first issue retries", () => turns === 2);
    const first = await snapshot(ACME);
    proof.expect(
      "both roles use the first main commit after the retry, with one read",
      reads === 1 &&
        Bun.deepEquals(first?.profiles, saved(named[initial]!)) &&
        Bun.deepEquals(first?.sources, fromRepository) &&
        first?.mainCommit === initial &&
        proof.launches.filter((launch) => launch.profile?.model === "gpt-6.2-sol").length === 2,
      { reads, first },
    );
    await proof.start(ACME_B);
    await proof.waitFor("second issue starts", () => turns >= 3);
    const second = await snapshot(ACME_B);
    proof.expect(
      "the second issue takes both agents of the updated file",
      reads === 2 &&
        Bun.deepEquals(second?.profiles, saved(named[updated]!)) &&
        Bun.deepEquals(second?.sources, fromRepository) &&
        second?.mainCommit === updated,
      { reads, second },
    );
  },
} satisfies Proof;
