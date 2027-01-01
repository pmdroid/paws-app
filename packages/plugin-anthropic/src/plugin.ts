import { helpers } from "./helpers";
import { definePlugin, makerProvider, PLUGIN_API_VERSION } from "../../../src/plugins/api";
import { claudePlan } from "./claude-plan";

export const createProvider = (
  request?: Parameters<typeof makerProvider>[1],
  ...plan: Parameters<typeof claudePlan>
) =>
  makerProvider(
    {
      definition: definePlugin({
        kind: "inference-provider",
        name: "anthropic",
        apiVersion: PLUGIN_API_VERSION,
        implementationVersion: "0.4.0",
        needs: [],
      }),
      helpers,
      label: "Anthropic",
      signIns: [claudePlan(...plan)],
      key: {
        label: "Anthropic API key",
        description:
          "Anthropic bills what the work uses, apart from any Claude plan. Claude uses it for work without a Claude plan.",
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
      keyHeaders: (key) => ({ "x-api-key": key }),
    },
    request,
  );

// Why: The sign-in tests run the package's own sign-in against a fake service.
export default (_host?: unknown, ...plan: Parameters<typeof claudePlan>) =>
  createProvider(undefined, ...plan);
