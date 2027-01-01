import { helpers } from "./helpers";
import { definePlugin, makerProvider, PLUGIN_API_VERSION } from "../../../src/plugins/api";
import { chatgptPlan } from "./chatgpt-plan";

export const createProvider = (
  request?: Parameters<typeof makerProvider>[1],
  ...plan: Parameters<typeof chatgptPlan>
) =>
  makerProvider(
    {
      definition: definePlugin({
        kind: "inference-provider",
        name: "openai",
        apiVersion: PLUGIN_API_VERSION,
        implementationVersion: "0.4.0",
        needs: [],
      }),
      helpers,
      label: "OpenAI",
      signIns: [chatgptPlan(...plan)],
      key: {
        label: "OpenAI API key",
        description:
          "OpenAI bills what the work uses, apart from any ChatGPT plan. Codex uses it for work without a ChatGPT plan.",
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
      keyHeaders: (key) => ({ authorization: `Bearer ${key}` }),
    },
    request,
  );

// Why: The sign-in tests run the package's own sign-in against a fake service.
export default (_host?: unknown, ...plan: Parameters<typeof chatgptPlan>) =>
  createProvider(undefined, ...plan);
