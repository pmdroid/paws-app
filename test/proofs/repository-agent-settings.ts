import { writeAgentSettings, type AgentProfile } from "../../src/config";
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
const implementer: AgentProfile = { agent: "codex", model: "gpt-6.1-sol", effort: "high" };
const reviewer: AgentProfile = { agent: "claude", model: "opus" };
const presetImplementer: AgentProfile = { agent: "opencode", model: null };
const override: AgentProfile = { agent: "grok", model: null };
export default {
  covers: ["src/loop/orchestrator.ts", "src/repository-config/**"],
  summary:
    "YAML limits clamp the implementer and reject a reviewer outside the model allowlist. A YAML reviewer without a model allowlist takes precedence over the preset reviewer.",
  secondIssue: true,
  delegatePayload: { organizationId: "org" },
  ownerHasRunner: () => syncSteps(() => true),
  readRepositoryConfig: async () => file,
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
    const resultJson = JSON.stringify({
      ...JSON.parse(catalog!),
      identity: { session: "probe", model: "gpt-6.2-sol", provider: "openai" },
      efforts: [
        { id: "medium", name: "Medium" },
        { id: "high", name: "High" },
      ],
    });
    for (const model of ["", implementer.model!]) {
      await saveAgentModelCatalog(proof.store, {
        runnerId,
        userId,
        agent: "codex",
        model,
        updatedAt: Date.now(),
        resultJson,
      });
    }
    await writeAgentSettings(process.env.PAWS_HOME!, {
      defaults: { implementer: override, reviewer },
      presets: { preset: { implementer: presetImplementer, reviewer } },
    });
    file = parseRepositoryConfig(`version: 1
agents:
  allowed: [codex]
  models: [gpt-6.1-sol]
  max_effort: medium
  implementer: { agent: codex, model: sol, effort: high }
  reviewer: { agent: codex }
`);
    await proof.delegate();
    const snapshot = async (issueId: string) => {
      const item = (await listWorkItems(proof.store)).find((row) => row.linearIssueId === issueId);
      return item?.currentRunId
        ? await proof.store.run((q) => getRunProfileSteps(q, item.currentRunId!))
        : null;
    };
    const reportsLimits = await proof.waitFor("first run reports both limits", () =>
      ["clamped to medium", "not allowed for this repository"].every((message) =>
        proof.linear.progress.some(
          ({ kind, body }) => kind === "thought" && body.includes(message),
        ),
      ),
    );
    proof.expect("Linear reports the YAML effort clamp and model rejection", reportsLimits);
    const first = (await snapshot(ACME.issueId)) as { profiles: unknown };
    proof.expect(
      "the workspace reviewer is selected and the implementer runs at medium",
      Bun.deepEquals(first.profiles, {
        implementer: { ...implementer, effort: "medium" },
        reviewer,
      }) && proof.launches.some(({ profile }) => profile?.effort === "medium"),
      first,
    );
    file = parseRepositoryConfig(`version: 1
agents:
  allowed: [codex]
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
