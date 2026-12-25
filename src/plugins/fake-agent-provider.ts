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
      configSchema: false,
    },
    label: "Sample agent",
    runnerIntegrationId,
    restoresSessions: true,
    settings: { scope: "workspace", restartRequired: false, fields: [] },
    models: () => [{ id: "sample", label: "Sample", efforts: ["low", "high"], fast: false }],
    defaultSignIn: { subscription: "plan", api_key: "key" },
    signIns: [
      {
        kind: "token",
        id: "plan",
        billing: "subscription",
        help: "Paste the sample token.",
        async check(token) {
          return token === "sample"
            ? { files: [{ path: "sample.json", data: "e30=" }], expiresAt: 0 }
            : null;
        },
        runnerFiles: ({ expiresAt }) => [
          {
            path: ".paws/agent-credential.json",
            data: Buffer.from(
              JSON.stringify({ agent: name, accessToken: "sample", expiresAt, fields: {} }),
            ).toString("base64"),
          },
        ],
      },
      {
        kind: "api-key",
        id: "key",
        billing: "api_key",
        vendor: "Sample",
        async check(key) {
          return key === "sample";
        },
      },
    ],
  };
}
