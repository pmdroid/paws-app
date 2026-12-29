import { PLUGIN_API_VERSION, type AgentProvider } from "../../../src/plugins/api";

const MODELS = [
  "gpt-6.3-astra",
  "gpt-6.2-sol",
  "gpt-6.2-astra",
  "gpt-6.1-sol",
  "gpt-6-astra",
  "gpt-6.1-terra",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
];

// Why: "gpt-6.1-sol" is version 6.1 of "sol".
function codexModelFamily(model: string) {
  const [, version, family] = /^[a-z]+-(\d+(?:\.\d+)*)-(.+)$/.exec(model) ?? [];
  return family ? { family: family.toLowerCase(), version: version!.split(".").map(Number) } : null;
}

export function createCodexProvider(): AgentProvider {
  return {
    definition: {
      kind: "agent-provider",
      name: "codex",
      apiVersion: PLUGIN_API_VERSION,
      implementationVersion: "1.0.0",
      needs: [],
    },
    label: "Codex",
    runnerIntegrationId: "codex",
    restoresSessions: true,
    skills: true,
    hooks: true,
    review: "command",
    modelFamily: codexModelFamily,
    models: () =>
      MODELS.map((id) => ({
        id,
        label: id,
        efforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
        fast: false,
        ...(id === "gpt-6.1-sol" && { default: true }),
      })),
    modelsDev: { provider: "openai", prefix: "gpt-" },
    inference: {
      usualProvider: "openai",
      ownProvider: "openai",
      protocols: ["openai-responses"],
    },
  };
}
