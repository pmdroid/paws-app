import {
  definePlugin,
  PLUGIN_API_VERSION,
  type InferenceProvider,
} from "../../../../../src/plugins/api";

const AGENT = "scripted";

/* Why: Paws starts an agent only on an account. This one belongs to no service and opens nothing,
 * so its token is no secret.
 */
export default function plugin(): InferenceProvider {
  return {
    definition: definePlugin({
      kind: "inference-provider",
      name: "scripted-account",
      apiVersion: PLUGIN_API_VERSION,
      implementationVersion: "0.1.0",
      needs: [],
    }),
    label: "Scripted account",
    signIns: [
      {
        kind: "token",
        agent: AGENT,
        id: "stand-in",
        label: "Stand-in account",
        description: "For Paws' own test runs. The token is the word scripted.",
        link: { label: "About the test runs", url: "https://github.com/pmdroid/paws-app" },
        check: async (token) =>
          token === AGENT
            ? { files: [{ path: "scripted.json", data: "e30=" }], expiresAt: 0 }
            : null,
        runnerFiles: ({ expiresAt }) => [
          {
            path: ".paws/agent-credential.json",
            data: btoa(JSON.stringify({ agent: AGENT, accessToken: AGENT, expiresAt, fields: {} })),
          },
        ],
      },
    ],
  };
}
