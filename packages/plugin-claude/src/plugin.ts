import { PLUGIN_API_VERSION, type AgentProvider } from "../../../src/plugins/api";

// Why: "claude-opus-4-6" is version 4.6 of "opus".
function claudeModelFamily(model: string) {
  const [, family, version] = /^claude-([a-z]+)-(\d+(?:-\d+)*)$/.exec(model) ?? [];
  return family ? { family, version: version!.split("-").map(Number) } : null;
}

export function createClaudeProvider(): AgentProvider {
  return {
    definition: {
      kind: "agent-provider",
      name: "claude",
      apiVersion: PLUGIN_API_VERSION,
      implementationVersion: "1.0.0",
      needs: [],
    },
    label: "Claude",
    runnerIntegrationId: "claude",
    restoresSessions: true,
    skills: true,
    hooks: true,
    review: "command",
    modelFamily: claudeModelFamily,
    models: () =>
      ["opus", "fable", "sonnet", "haiku"].map((id) => ({
        id,
        label: id,
        efforts: ["low", "medium", "high", "xhigh", "max"],
        fast: false,
        ...(id === "fable" && { default: true }),
      })),
    modelsDev: { provider: "anthropic", prefix: "claude-" },
    inference: {
      usualProvider: "anthropic",
      ownProvider: "anthropic",
      protocols: ["anthropic-messages"],
      modelNote: (model) =>
        /(^|\/)claude-/.test(model)
          ? null
          : "Anthropic supports Claude Code only with Claude models. This one may work less well.",
    },
  };
}
