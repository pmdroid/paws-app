import type { ProviderSignIn } from "../../../src/plugins/api";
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

export function claudePlan(
  now = Date.now,
  check: (token: string) => Promise<boolean> = checkClaudeToken,
  usageOrigin?: string,
): ProviderSignIn {
  return {
    agent: "claude",
    kind: "token",
    id: "setup-token",
    tokenHealth,
    usage: (credential) => claudeUsage(credential, now, usageOrigin),
    label: "Claude plan",
    description:
      'Uses your Claude plan and its limits. Run "claude setup-token" on your computer and paste the token here. It works for a year.',
    link: {
      label: "How to make a setup token",
      url: "https://code.claude.com/docs/en/authentication#generate-a-long-lived-token",
    },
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
  };
}
