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
    defaultSignIn: { subscription: "plan" },
    signIns: [
      {
        kind: "token",
        id: "plan",
        label: "Sample plan",
        description: "Uses the sample plan. Paste the sample token.",
        link: { label: "About the sample plan", url: "https://sample.example/plan" },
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
    ],
  };
}
