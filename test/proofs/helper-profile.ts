import { writeAgentSettings } from "../fixture-agent-defaults";
import { readAgentSettings, loadSettings } from "../../src/config";
import { getWorkItemRepository, listWorkItems, syncSteps } from "../../src/db";
import { ACME, ACME_B, type Proof } from "./harness";

export default {
  covers: [
    "src/config/agents.ts",
    "src/loop/task-planner.ts",
    "src/loop/task-classifier.ts",
    "src/loop/repository-selection.ts",
  ],
  summary:
    "Classification and repository answer interpretation use the configured helper, then use the implementer after the environment default is removed.",
  linearTaskModes: true,
  secondIssue: true,
  secondRepository: "docs",
  env: {
    PAWS_DEFAULT_HELPER_AGENT: "grok",
    PAWS_DEFAULT_HELPER_MODEL: "fast",
    PAWS_DEFAULT_HELPER_EFFORT: "low",
  },
  modelCatalogs: () => syncSteps(() => [{ agent: "grok", models: [{ id: "grok-4-fast" }] }]),
  agentOptions: () => ({
    authMethods: [{ id: "cached_token", name: "Cached login" }],
    modelEfforts: { "grok-4-fast": ["low"] },
  }),
  agent(input) {
    const text =
      input.purpose === "classify"
        ? '{"mode":"code"}'
        : input.purpose === "select_repository"
          ? '{"repositoryFullName":"acme/widgets"}'
          : null;
    return text
      ? [
          {
            type: "update",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
          },
        ]
      : [];
  },
  async run(proof) {
    let checked = 0;
    for (const [issue, expected] of [
      [ACME, { agent: "grok", model: "grok-4-fast", effort: "low" }],
      [ACME_B, { agent: "claude", model: null, fast: false }],
    ] as const) {
      if (issue === ACME_B) {
        const home = process.env.PAWS_HOME!;
        const settings = readAgentSettings(loadSettings(home));
        delete settings.defaults.helper;
        await writeAgentSettings(home, settings);
      }
      await proof.delegate(issue);
      const asked = await proof.waitFor(
        "Paws asks which repository to use",
        async () => (await proof.itemState(issue)) === "awaiting_input",
      );
      proof.expect(`${issue.identifier} waits for repository selection`, asked);
      await proof.answerInLinear("Use the one for counting widgets, please.", issue);
      const item = (await listWorkItems(proof.store)).find(
        (row) => row.linearIssueId === issue.issueId,
      );
      const bound = await proof.waitFor("Paws binds the interpreted repository", async () =>
        Boolean(item && (await getWorkItemRepository(proof.store, item.id))?.repo === "widgets"),
      );
      proof.expect(`${issue.identifier} binds acme/widgets`, bound);
      const helpers = proof.launches
        .slice(checked)
        .filter(({ purpose }) => purpose === "classify" || purpose === "select_repository")
        .map(({ purpose, profile }) => ({ purpose, profile }));
      proof.expect(
        `${issue.identifier} uses the expected profile for both helper turns`,
        Bun.deepEquals(
          helpers,
          ["classify", "select_repository"].map((purpose) => ({ purpose, profile: expected })),
        ),
        helpers,
      );
      checked = proof.launches.length;
    }
  },
} satisfies Proof;
