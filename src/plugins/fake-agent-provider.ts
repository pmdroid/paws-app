import { PLUGIN_API_VERSION, type AgentProvider } from "./api";

/* Security: Offline fixture. No credentials from the caller are retained. */
export function createFakeAgentProvider(
  name = "sample-agent",
  runnerIntegrationId = "codex",
): AgentProvider {
  return {
    definition: {
      kind: "agent-provider",
      name,
      apiVersion: PLUGIN_API_VERSION,
      implementationVersion: "0.2.0",
      needs: [],
    },
    label: "Sample agent",
    runnerIntegrationId,
    restoresSessions: true,
    skills: false,
    hooks: false,
    review: null,
    models: () => [{ id: "sample", label: "Sample", efforts: ["low", "high"], fast: false }],
    inference: { usualProvider: "example-inference", protocols: ["openai-responses"] },
  };
}
