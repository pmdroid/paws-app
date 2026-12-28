import { agentsYaml } from "../fixture-agents";
import { type AgentProfile } from "../../src/config";
import { AgentServiceError } from "../../src/core";
import {
  getRunProfileSteps,
  latestModelCatalogSteps,
  saveAgentModelCatalog,
  syncSteps,
} from "../../src/db";
import { repositoryProfileSteps } from "../../src/runner-models";
import { parseRepositoryConfig } from "../../src/repository-config";
import { offerFixtureModels, seed } from "../pglite-fixtures";
import { workspaceWithRunners } from "../runner-slot-fixture";
import { ACME, ACME_B, type Proof } from "./harness";

let runnerId: string;
let workspaceId: string;
let file: ReturnType<typeof parseRepositoryConfig>;
const OPUS = "claude-opus-5-5";
const implementer: AgentProfile = { agent: "claude", model: "opus", effort: "high" };
const reviewer: AgentProfile = { agent: "codex", model: "gpt-6.1-sol" };
export default {
  covers: ["src/loop/orchestrator.ts", "src/repository-config/**"],
  summary:
    "Work in a repository runs only with the agents that its paws.yaml names, and waits when it names none.",
  agents: { implementer: { agent: "opencode", model: null } },
  ownerHasRunner: () => syncSteps(() => true),
  readRepositoryConfig: async () => file,
  modelCatalogs: () =>
    syncSteps(() => [
      { agent: "claude", models: [{ id: OPUS }] },
      { agent: "codex", models: [{ id: "gpt-6.1-sol" }, { id: "gpt-6.2-sol" }] },
    ]),
  repositoryProfile: (q, itemId, role, profile, repository) =>
    profile.agent === "opencode"
      ? syncSteps(() => "no usable agent account")
      : repositoryProfileSteps(
          q,
          { previewSteps: () => syncSteps(() => [{ id: runnerId, workspaceId }]) },
          itemId,
          role,
          profile,
          repository,
        ),
  agent(input) {
    if (input.purpose === "implement") throw new AgentServiceError("Overloaded");
    return [];
  },
  async run(proof) {
    const { workspace, pair, userId } = await workspaceWithRunners(proof.store);
    runnerId = await pair("test", 2, null);
    await seed(proof.store, (q) => q.orm.delete(q.t.workspaceRepository));
    workspaceId = workspace.id;
    await offerFixtureModels(proof.store, runnerId, "codex", ["gpt-6.1-sol", "gpt-6.2-sol"]);
    await offerFixtureModels(proof.store, runnerId, "claude", [OPUS]);
    const catalog = await proof.store.run((q) => latestModelCatalogSteps(q, runnerId, "claude"));
    await saveAgentModelCatalog(proof.store, {
      runnerId,
      userId,
      agent: "claude",
      model: OPUS,
      updatedAt: Date.now(),
      resultJson: JSON.stringify({
        ...JSON.parse(catalog!),
        efforts: [
          { id: "medium", name: "Medium" },
          { id: "high", name: "High" },
        ],
      }),
    });
    file = parseRepositoryConfig(agentsYaml({ implementer, reviewer }));
    await proof.start();
    const snapshot = async (issue: typeof ACME) => {
      const item = await proof.item(issue);
      return item?.currentRunId
        ? await proof.store.run((q) => getRunProfileSteps(q, item.currentRunId!))
        : null;
    };
    await proof.waitFor("first issue starts", async () => !!(await snapshot(ACME)));
    const first = (await snapshot(ACME)) as {
      profiles: unknown;
      sources: Record<string, string>;
      profileThoughts?: string[];
    };
    proof.expect(
      "the run records the active YAML roles and no refusal",
      Bun.deepEquals(first.profiles, {
        implementer: { ...implementer, model: OPUS },
        reviewer,
      }) &&
        Object.values(first.sources).join() === "repository,repository" &&
        (first.profileThoughts ?? []).length === 0,
      first,
    );
    file = parseRepositoryConfig("version: 1\nmerge: { high_risk_paths: [docs/**] }\n");
    await proof.start(ACME_B);
    await proof.waitFor("second issue asks for agents", async () =>
      (await proof.questions()).some(({ body }) => body.includes("names no agents")),
    );
    const asked = await proof.questions();
    proof.expect(
      "a file without agents stops the second issue with an example to copy",
      (await proof.itemState(ACME_B)) === "queued" &&
        asked.some(({ body }) => body.includes("implementer: {agent: claude}")),
      asked,
    );
    file = parseRepositoryConfig(
      agentsYaml({ implementer, reviewer: { agent: "codex", model: "gpt-6.2-sol" } }),
    );
    await proof.checkPolicyBlocks();
    await proof.waitFor("second issue starts", async () => !!(await snapshot(ACME_B)));
    const second = (await snapshot(ACME_B)) as {
      profiles: { reviewer: unknown };
      sources: unknown;
    };
    proof.expect(
      "the second issue starts with the agents that the file then names",
      Bun.deepEquals(second.profiles.reviewer, { agent: "codex", model: "gpt-6.2-sol" }) &&
        Bun.deepEquals(second.sources, { implementer: "repository", reviewer: "repository" }),
      second,
    );
  },
} satisfies Proof;
