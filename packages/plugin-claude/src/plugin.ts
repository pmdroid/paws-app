import {
  PLUGIN_API_VERSION,
  defineApiKeySignIn,
  openRouterSignIn,
  type AgentProvider,
} from "../../../src/plugins/api";
import { claudeUsage, tokenHealth } from "./usage";

export async function checkClaudeToken(
  token: string,
  request: (url: string, init?: RequestInit) => Promise<Response> = fetch,
) {
  const response = await request("https://api.anthropic.com/v1/models", {
    headers: {
      Authorization: `Bearer ${token}`,
      "anthropic-beta": "oauth-2025-04-20",
      "anthropic-version": "2023-06-01",
    },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 401) return false;
  if (response.ok) return true;
  throw new Error(`Claude token check failed with status ${response.status}`);
}

export function createClaudeProvider(
  now = Date.now,
  check: (token: string) => Promise<boolean> = checkClaudeToken,
  request?: (url: string, init?: RequestInit) => Promise<Response>,
  usageOrigin?: string,
): AgentProvider {
  const url = "https://api.anthropic.com/v1/models";
  return {
    definition: {
      kind: "agent-provider",
      name: "claude",
      apiVersion: PLUGIN_API_VERSION,
      implementationVersion: "1.0.0",
      needs: [],
    },
    label: "Claude",
    runnerIntegrationId: "claude",
    restoresSessions: true,
    usage: (credential) => claudeUsage(credential, now, usageOrigin),
    models: () =>
      ["opus", "fable", "sonnet", "haiku"].map((id) => ({
        id,
        label: id,
        efforts: ["low", "medium", "high", "xhigh", "max"],
        fast: false,
        ...(id === "fable" && { default: true }),
      })),
    modelsDev: { provider: "anthropic", prefix: "claude-" },
    signIns: [
      {
        kind: "token",
        id: "setup-token",
        tokenHealth,
        billing: "subscription",
        help: "Run claude setup-token and paste it.",
        async check(token) {
          if (!/^sk-ant-oat01-[A-Za-z0-9_-]+$/.test(token) || !(await check(token))) return null;
          const createdAt = now(),
            expiresAt = createdAt + 365 * 86400000;
          const value = { kind: "oauth_token", token, createdAt, expiresAt };
          return {
            expiresAt,
            files: [
              {
                path: ".claude/paws-oauth.json",
                data: Buffer.from(JSON.stringify(value)).toString("base64"),
              },
            ],
          };
        },
        runnerFiles: ({ files }) => files,
      },
      defineApiKeySignIn(
        "Anthropic",
        url,
        (key) => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
        request,
      ),
      openRouterSignIn(request),
    ],
    defaultSignIn: { subscription: "setup-token", api_key: "api-key" },
    inference: {
      ownProvider: "anthropic",
      protocols: ["anthropic-messages"],
      modelNote: (model) =>
        /(^|\/)claude-/.test(model)
          ? null
          : "Anthropic supports Claude Code only with Claude models. This one may work less well.",
    },
  };
}
