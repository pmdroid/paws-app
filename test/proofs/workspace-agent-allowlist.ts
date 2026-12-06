import { writeAgentSettings, type AgentProfiles } from "../../src/config";
import { AgentServiceError } from "../../src/core";
import { getRunProfileSteps, listWorkItems, syncSteps } from "../../src/db";
import { parseRepositoryConfig } from "../../src/repository-config";
import { repositoryProfileSteps } from "../../src/runner-models";
import { offerFixtureModels, seed } from "../pglite-fixtures";
import { workspaceWithRunners } from "../runner-slot-fixture";
import { ACME, ACME_B, type Proof } from "./harness";

let runnerId: string;
let workspaceId: string;
let file: ReturnType<typeof parseRepositoryConfig>;
const defaults: AgentProfiles = {
  implementer: { agent: "codex", model: "gpt-6.0-sol" },
  reviewer: { agent: "codex", model: "gpt-6.1-sol" },
};

export default {
  covers: ["src/config/agents.ts", "src/runner-models/index.ts", "src/loop/orchestrator.ts"],
  summary: "Workspace allowlist denials keep work running on the role default.",
  secondIssue: true,
  delegatePayload: { organizationId: "org" },
  ownerHasRunner: () => syncSteps(() => true),
  readRepositoryConfig: async () => file,
  repositoryProfile: (q, itemId, role, profile, repository, limits, allowed) =>
    repositoryProfileSteps(
      q,
      { previewSteps: () => syncSteps(() => [{ id: runnerId, workspaceId }]) },
      itemId,
      role,
      profile,
      repository,
      limits,
      allowed,
    ),
  agent(input) {
    if (input.purpose === "implement") throw new AgentServiceError("Overloaded");
    return [];
  },
  async run(proof) {
    const { workspace, pair } = await workspaceWithRunners(proof.store);
    runnerId = await pair("test", 2, null);
    workspaceId = workspace.id;
    await seed(proof.store, (q) => q.orm.delete(q.t.workspaceRepository));
    const models = ["gpt-6.0-sol", "gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.3-sol", "gpt-6.4-sol"];
    await offerFixtureModels(proof.store, runnerId, "codex", models);
    await writeAgentSettings(process.env.PAWS_HOME!, {
      defaults,
      allowed: {
        agents: ["codex"],
        models: { codex: models.filter((id) => id !== "gpt-6.3-sol") },
      },
      presets: {
        preset: {
          implementer: { agent: "codex", model: "gpt-6.3-sol" },
          reviewer: { agent: "grok", model: null },
        },
      },
    });
    file = parseRepositoryConfig(`version: 1
agents:
  models: [gpt-6.2-sol, gpt-6.3-sol]
  implementer: { agent: claude }
  reviewer: { agent: codex, model: sol }
`);
    const snapshot = async (issueId: string) => {
      const item = (await listWorkItems(proof.store)).find((row) => row.linearIssueId === issueId);
      return item?.currentRunId
        ? ((await proof.store.run((q) => getRunProfileSteps(q, item.currentRunId!))) as {
            profiles: AgentProfiles;
            sources: unknown;
          } | null)
        : null;
    };
    const denials = () =>
      proof.linear.progress.filter(
        ({ kind, body }) => kind === "thought" && body.includes("not allowed for this workspace"),
      );
    await proof.delegate();
    const started = await proof.waitFor(
      "YAML denial and default implementer launch",
      () =>
        denials().some(({ body }) => body.startsWith("`.agents/paws.yaml` asks for implementer")) &&
        proof.launches.some(
          ({ purpose, profile }) =>
            purpose === "implement" && Bun.deepEquals(profile, defaults.implementer),
        ),
    );
    const first = await snapshot(ACME.issueId);
    proof.expect(
      "YAML Claude falls back to Codex and reports the workspace denial in Linear",
      started && Bun.deepEquals(first?.profiles.implementer, defaults.implementer),
      { first, denials: denials() },
    );
    proof.expect(
      "the reviewer family resolves to the newest model allowed by both lists",
      first?.profiles.reviewer.model === "gpt-6.2-sol",
      first,
    );
    file = parseRepositoryConfig("version: 1\n");
    proof.linear.repositoryHints.set(ACME_B.issueId, {
      mentions: [],
      issueLabels: [],
      parentLabels: [],
      projectLabels: [],
      profileLabels: { implementer: "preset", reviewer: "preset" },
    });
    await proof.delegate(ACME_B);
    const reported = await proof.waitFor(
      "both preset profiles report a denial",
      () => denials().filter(({ body }) => body.startsWith("Linear preset")).length === 2,
    );
    const second = await snapshot(ACME_B.issueId);
    proof.expect(
      "both denied preset roles use workspace defaults without asking a question",
      reported &&
        Bun.deepEquals(second?.profiles, defaults) &&
        Bun.deepEquals(second?.sources, { implementer: "workspace", reviewer: "workspace" }) &&
        proof.linear.questions.length === 0,
      second,
    );
  },
} satisfies Proof;
