import { writeAgentSettings } from "../fixture-agent-defaults";
import { type AgentProfile } from "../../src/config";
import { AgentServiceError } from "../../src/core";
import {
  getRunProfileSteps,
  listWorkItems,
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
const presetImplementer: AgentProfile = { agent: "opencode", model: null };
const override: AgentProfile = { agent: "grok", model: null };
export default {
  covers: ["src/loop/orchestrator.ts", "src/repository-config/**"],
  summary:
    "A YAML implementer runs at its own effort when a runner probed it. A YAML reviewer takes precedence over the preset reviewer.",
  secondIssue: true,
  delegatePayload: { organizationId: "org" },
  ownerHasRunner: () => syncSteps(() => true),
  readRepositoryConfig: async () => file,
  modelCatalogs: () => syncSteps(() => []),
  repositoryProfile: (q, itemId, role, profile, repository, allowed) =>
    profile.agent === "grok"
      ? syncSteps(() => "no usable agent account")
      : repositoryProfileSteps(
          q,
          { previewSteps: () => syncSteps(() => [{ id: runnerId, workspaceId }]) },
          itemId,
          role,
          profile,
          repository,
          allowed,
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
    await writeAgentSettings(process.env.PAWS_HOME!, {
      defaults: { implementer: override, reviewer },
      presets: { preset: { implementer: presetImplementer, reviewer } },
    });
    file = parseRepositoryConfig(`version: 1
agents:
  implementer: { agent: claude, model: opus, effort: high }
`);
    await proof.delegate();
    const snapshot = async (issueId: string) => {
      const item = (await listWorkItems(proof.store)).find((row) => row.linearIssueId === issueId);
      return item?.currentRunId
        ? await proof.store.run((q) => getRunProfileSteps(q, item.currentRunId!))
        : null;
    };
    await proof.waitFor("first issue starts", async () => !!(await snapshot(ACME.issueId)));
    const first = (await snapshot(ACME.issueId)) as { profiles: unknown };
    proof.expect(
      "the YAML implementer runs at high with the workspace reviewer",
      Bun.deepEquals(first.profiles, {
        implementer: { ...implementer, model: OPUS },
        reviewer,
      }) && proof.launches.some(({ profile }) => profile?.effort === "high"),
      first,
    );
    file = parseRepositoryConfig(`version: 1
agents:
  reviewer: { agent: codex, model: gpt-6.2-sol }
`);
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
      "the YAML reviewer takes precedence over the preset reviewer",
      Bun.deepEquals((second as { profiles: unknown }).profiles, {
        implementer: presetImplementer,
        reviewer: { agent: "codex", model: "gpt-6.2-sol" },
      }),
      second,
    );
  },
} satisfies Proof;
