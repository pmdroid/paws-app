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
const reviewerFallback = { agent: "claude", model: "sonnet" } as const;
const helper = { agent: "opencode", model: "small" } as const;
const presetImplementer: AgentProfile = { agent: "opencode", model: null };
const override: AgentProfile = { agent: "grok", model: null };
export default {
  covers: ["src/loop/orchestrator.ts", "src/repository-config/**"],
  summary:
    "Repository profiles override both preset roles and both environment defaults. Omitted roles inherit.",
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
      defaults: { implementer: override, reviewer, reviewerFallback, helper },
      presets: { preset: { implementer: presetImplementer, reviewer } },
    });
    file = parseRepositoryConfig(`version: 1
agents:
  implementer: { agent: claude, model: opus, effort: high }
  reviewer: { agent: codex, model: gpt-6.1-sol }
  reviewer_fallback: { agent: claude, model: haiku }
  helper: { agent: grok, model: fast }
`);
    for (const issue of [ACME, ACME_B])
      proof.linear.repositoryHints.set(issue.issueId, {
        mentions: [],
        issueLabels: [],
        parentLabels: [],
        projectLabels: [],
        profileLabels: { implementer: "preset", reviewer: "preset" },
      });
    await proof.delegate();
    const snapshot = async (issueId: string) => {
      const item = (await listWorkItems(proof.store)).find((row) => row.linearIssueId === issueId);
      return item?.currentRunId
        ? await proof.store.run((q) => getRunProfileSteps(q, item.currentRunId!))
        : null;
    };
    await proof.waitFor("first issue starts", async () => !!(await snapshot(ACME.issueId)));
    const first = (await snapshot(ACME.issueId)) as {
      profiles: unknown;
      sources: Record<string, string>;
      profileThoughts: string[];
    };
    proof.expect(
      "the run records all four YAML roles and one thought naming the preset and both profiles",
      Bun.deepEquals(first.profiles, {
        implementer: { ...implementer, model: OPUS },
        reviewer,
        reviewerFallback: { agent: "claude", model: "haiku" },
        helper: { agent: "grok", model: "fast" },
      }) &&
        Object.values(first.sources).join() === "repository,repository,repository,repository" &&
        first.profileThoughts.length === 1 &&
        /"preset".*paws.yaml.*claude.*gpt-6.1-sol/.test(first.profileThoughts[0]!),
      first,
    );
    file = parseRepositoryConfig(`version: 1
agents:
  reviewer: { agent: codex, model: gpt-6.2-sol }
`);
    await proof.delegate(ACME_B);
    await proof.waitFor("preset issue starts", async () => !!(await snapshot(ACME_B.issueId)));
    const second = await snapshot(ACME_B.issueId);
    proof.expect(
      "the YAML reviewer takes precedence over the preset reviewer",
      Bun.deepEquals((second as { profiles: unknown }).profiles, {
        implementer: presetImplementer,
        reviewer: { agent: "codex", model: "gpt-6.2-sol" },
        reviewerFallback,
        helper,
      }) &&
        Bun.deepEquals((second as { sources: unknown }).sources, {
          implementer: "label",
          reviewer: "repository",
          reviewerFallback: "environment",
          helper: "environment",
        }),
      second,
    );
  },
} satisfies Proof;
