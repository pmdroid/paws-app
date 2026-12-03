import { writeAgentSettings, type AgentProfile } from "../../src/config";
import { AgentServiceError } from "../../src/core";
import {
  getRunProfileSteps,
  listWorkItems,
  latestModelCatalogSteps,
  saveAgentModelCatalog,
  saveRepositoryAgentSettingsSteps,
  syncSteps,
} from "../../src/db";
import { repositoryProfileSteps } from "../../src/runner-models";
import { offerFixtureModels, seed } from "../pglite-fixtures";
import { workspaceWithRunners } from "../runner-slot-fixture";
import { ACME, ACME_B, type Proof } from "./harness";

let runnerId: string;
let workspaceId: string;
const implementer: AgentProfile = { agent: "codex", model: "gpt-6.1-sol", effort: "high" };
const reviewer: AgentProfile = { agent: "claude", model: "opus" };
const presetImplementer: AgentProfile = { agent: "opencode", model: null };
const override: AgentProfile = { agent: "grok", model: null };
const limits = {
  allowedAgents: ["codex"],
  allowedModels: { codex: ["gpt-6.1-sol"] },
  maxEffort: { codex: "medium" },
  reviewer: null,
};

export default {
  covers: ["src/loop/orchestrator.ts"],
  summary:
    "Repository limits clamp a file request and reject its reviewer. The admin override wins over the preset on the next issue.",
  secondIssue: true,
  delegatePayload: { organizationId: "org" },
  ownerHasRunner: () => syncSteps(() => true),
  readRepositoryConfig: async () => ({
    vm: { packages: [] },
    agents: { implementer, reviewer: { agent: "codex", model: "gpt-6.2-sol" } },
  }),
  modelCatalogs: () => syncSteps(() => []),
  repositoryProfile: (q, itemId, role, profile, repository, settings) =>
    profile.agent === "grok"
      ? syncSteps(() => "no usable agent account")
      : repositoryProfileSteps(
          q,
          { previewSteps: () => syncSteps(() => [{ id: runnerId, workspaceId }]) },
          itemId,
          role,
          profile,
          repository,
          settings,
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
    await offerFixtureModels(proof.store, runnerId, "codex", [implementer.model!, "gpt-6.2-sol"]);
    const catalog = await proof.store.run((q) => latestModelCatalogSteps(q, runnerId, "codex"));
    await saveAgentModelCatalog(proof.store, {
      runnerId,
      userId,
      agent: "codex",
      model: implementer.model!,
      updatedAt: Date.now(),
      resultJson: JSON.stringify({
        ...JSON.parse(catalog!),
        efforts: [
          { id: "medium", name: "Medium" },
          { id: "high", name: "High" },
        ],
      }),
    });
    const save = (settings: Parameters<typeof saveRepositoryAgentSettingsSteps>[3]) =>
      proof.store.run((q) =>
        saveRepositoryAgentSettingsSteps(q, workspace.id, ACME.repository, settings),
      );
    await writeAgentSettings(process.env.PAWS_HOME!, {
      defaults: { implementer: override, reviewer },
      presets: { preset: { implementer: presetImplementer, reviewer } },
    });
    await save(limits);
    await proof.delegate();
    const snapshot = async (issueId: string) => {
      const item = (await listWorkItems(proof.store)).find((row) => row.linearIssueId === issueId);
      return item?.currentRunId
        ? await proof.store.run((q) => getRunProfileSteps(q, item.currentRunId!))
        : null;
    };
    await proof.waitFor("first run reports both limits", () =>
      ["clamped to medium", "not allowed for this repository"].every((message) =>
        proof.linear.progress.some(
          ({ kind, body }) => kind === "thought" && body.includes(message),
        ),
      ),
    );
    const first = (await snapshot(ACME.issueId)) as { profiles: unknown };
    proof.expect(
      "the workspace reviewer is selected and the implementer runs at medium",
      Bun.deepEquals(first.profiles, {
        implementer: { ...implementer, effort: "medium" },
        reviewer,
      }) && proof.launches.some(({ profile }) => profile?.effort === "medium"),
      first,
    );
    await save({ ...limits, allowedAgents: ["claude"], reviewer: override });
    proof.linear.repositoryHints.set(ACME_B.issueId, {
      mentions: [],
      issueLabels: [],
      parentLabels: [],
      projectLabels: [],
      profileLabels: { reviewer: "preset" },
    });
    await proof.delegate(ACME_B);
    await proof.waitFor("preset issue starts", async () => !!(await snapshot(ACME_B.issueId)));
    const second = await snapshot(ACME_B.issueId);
    proof.expect(
      "the preset implementer bypasses the limits and the admin reviewer replaces the preset and file reviewer",
      Bun.deepEquals((second as { profiles: unknown }).profiles, {
        implementer: presetImplementer,
        reviewer: override,
      }),
      second,
    );
    await proof.waitFor(
      "matching override stops the first issue on retry",
      async () => (await proof.itemState()) === "failed",
    );
  },
} satisfies Proof;
