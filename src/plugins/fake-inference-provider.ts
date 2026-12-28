import { definePlugin, PLUGIN_API_VERSION, type InferenceProvider } from "./api";

export function fakeInferenceProvider(): InferenceProvider {
  return {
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
