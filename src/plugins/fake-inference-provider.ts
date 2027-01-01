import { definePlugin, PLUGIN_API_VERSION, type KeyProvider, type ProviderSignIn } from "./api";

/* Security: Offline fixture. No credentials from the caller are retained. */
const samplePlan = (agent: string): ProviderSignIn => ({
  kind: "token",
  agent,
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
        JSON.stringify({ agent, accessToken: "sample", expiresAt, fields: {} }),
      ).toString("base64"),
    },
  ],
});

/* Why: With agents, it also has the sample plan for each of them. */
export function fakeInferenceProvider(...agents: readonly string[]): KeyProvider {
  return {
    signIns: agents.map(samplePlan),
    definition: definePlugin({
      kind: "inference-provider",
      name: "example-inference",
      apiVersion: PLUGIN_API_VERSION,
      implementationVersion: "1.0.0",
      needs: [],
    }),
    label: "Example",
    key: {
      label: "Example API key",
      description: "Example bills each request.",
      link: { label: "Create an Example key", url: "https://inference.example/keys" },
    },
    endpoints: { "openai-responses": "https://inference.example/v1" },
    keyHeaders: (_protocol, key) => ({ authorization: `Bearer ${key}` }),
    refused: (_protocol, body) =>
      Object.hasOwn(body, "example_refused") ? "example_refused" : null,
    checkKey: async (key) => key === "good-key",
    models: async () => [
      {
        id: "example-large-2",
        label: "Example Large 2",
        contextTokens: 128_000,
        tools: true,
        protocols: ["openai-responses"],
        price: { input: 1, output: 4 },
      },
    ],
  };
}
