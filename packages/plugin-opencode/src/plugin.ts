import { PLUGIN_API_VERSION, type AgentProvider } from "../../../src/plugins/api";

export function createOpencodeProvider(): AgentProvider {
  return {
    definition: {
      kind: "agent-provider",
      name: "opencode",
      apiVersion: PLUGIN_API_VERSION,
      implementationVersion: "1.0.0",
      needs: [],
    },
    label: "OpenCode",
    runnerIntegrationId: "opencode",
    restoresSessions: true,
    skills: false,
    hooks: false,
    review: "session",
    reviewCommand: "/review",
    // Why: OpenCode names a model "provider/model" with models.dev's own provider IDs.
    modelsDevModel(model) {
      const slash = model.indexOf("/");
      return slash > 0 && slash < model.length - 1
        ? { provider: model.slice(0, slash), model: model.slice(slash + 1) }
        : null;
    },
    inference: {
      usualProvider: "opencode-console",
      protocols: ["openai-chat", "openai-responses", "anthropic-messages"],
    },
  };
}
