import { definePlugin, makerProvider, PLUGIN_API_VERSION } from "../../../src/plugins/api";

export const createProvider = (request?: Parameters<typeof makerProvider>[1]) =>
  makerProvider(
    {
      definition: definePlugin({
        kind: "inference-provider",
        name: "openai",
        apiVersion: PLUGIN_API_VERSION,
        implementationVersion: "0.1.0",
        needs: [],
      }),
      label: "OpenAI",
      key: {
        label: "OpenAI API key",
        description:
          "OpenAI bills what the work uses, apart from any ChatGPT plan. Paws uses the key only where paws.yaml names openai as the provider.",
        link: {
          label: "Get an OpenAI API key",
          url: "https://developers.openai.com/api/docs/quickstart",
        },
      },
      endpoints: { "openai-responses": "https://api.openai.com/v1" },
      modelsDev: "openai",
      keyCheck: {
        url: "https://api.openai.com/v1/models",
        headers: (key) => ({ authorization: `Bearer ${key}` }),
      },
    },
    request,
  );

export default () => createProvider();
