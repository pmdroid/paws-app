import { definePlugin, makerProvider, PLUGIN_API_VERSION } from "../../../src/plugins/api";

export const createProvider = (request?: Parameters<typeof makerProvider>[1]) =>
  makerProvider(
    {
      definition: definePlugin({
        kind: "inference-provider",
        name: "anthropic",
        apiVersion: PLUGIN_API_VERSION,
        implementationVersion: "0.1.0",
        needs: [],
      }),
      label: "Anthropic",
      key: {
        label: "Anthropic API key",
        description:
          "Anthropic bills what the work uses, apart from any Claude plan. Paws uses the key only where paws.yaml names anthropic as the provider.",
        link: {
          label: "Get an Anthropic API key",
          url: "https://platform.claude.com/docs/en/get-api-key",
        },
      },
      endpoints: { "anthropic-messages": "https://api.anthropic.com" },
      modelsDev: "anthropic",
      keyCheck: {
        url: "https://api.anthropic.com/v1/models",
        headers: (key) => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
      },
    },
    request,
  );

export default () => createProvider();
