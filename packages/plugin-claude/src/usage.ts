import {
  credentialJson,
  usageHttpError,
  usageTokenExpired,
  type AgentCredential,
  type AgentUsageResult,
} from "../../../src/plugins/api";
import { z } from "zod";

const SETUP_TOKEN_PATH = ".claude/paws-oauth.json";
const setupToken = z.strictObject({
  kind: z.literal("oauth_token"),
  token: z.string().regex(/^sk-ant-oat01-[A-Za-z0-9_-]+$/),
  createdAt: z.number(),
  expiresAt: z.number(),
});
export function tokenHealth(credential: AgentCredential, now: number) {
  if (!credential.files.some((file) => file.path === SETUP_TOKEN_PATH)) return null;
  const { expiresAt } = setupToken.parse(credentialJson(credential, SETUP_TOKEN_PATH));
  return {
    expiresAt,
    health: expiresAt - now <= 14 * 86_400_000 ? "expiring" : "healthy",
  } as const;
}
const signedIn = z.object({
  claudeAiOauth: z.object({ accessToken: z.string(), expiresAt: z.number() }),
});
const window = z.object({
  utilization: z.number().finite(),
  resets_at: z.iso.datetime({ offset: true }).nullable(),
});
const WINDOWS = {
  five_hour: "5-hour",
  seven_day: "Weekly",
  seven_day_sonnet: "Sonnet weekly",
  seven_day_opus: "Opus weekly",
};

export async function claudeUsage(
  credential: AgentCredential,
  now: () => number,
  origin = "https://api.anthropic.com",
): Promise<AgentUsageResult> {
  if (credential.files.some((file) => file.path === SETUP_TOKEN_PATH)) {
    const setup = setupToken.parse(credentialJson(credential, SETUP_TOKEN_PATH));
    if (setup.expiresAt <= now()) return usageTokenExpired;
    return setupTokenUsage(origin, setup.token);
  }
  const { claudeAiOauth: oauth } = signedIn.parse(
    credentialJson(credential, ".claude/.credentials.json"),
  );
  if (oauth.expiresAt <= now()) return usageTokenExpired;
  const response = await fetch(new URL("api/oauth/usage", origin + "/"), {
    headers: {
      "Content-Type": "application/json",
      "anthropic-beta": "oauth-2025-04-20",
      Authorization: `Bearer ${oauth.accessToken}`,
    },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 401) return { state: "sign-in-refused", retryAfterMs: null };
  if (!response.ok) return usageHttpError(response.status);
  const body = z.record(z.string(), z.unknown()).parse(await response.json());
  return {
    state: "ok",
    limits: Object.entries(WINDOWS).flatMap(([key, label]) => {
      if (body[key] == null) return [];
      const w = window.parse(body[key]);
      return [
        {
          window: label,
          usedPercent: w.utilization,
          resetsAt: w.resets_at === null ? null : Date.parse(w.resets_at),
        },
      ];
    }),
  };
}

const SETUP_TOKEN_WINDOWS = [
  ["5h", "5-hour"],
  ["7d", "Weekly"],
] as const;

async function setupTokenUsage(origin: string, token: string): Promise<AgentUsageResult> {
  const response = await fetch(new URL("v1/messages", origin + "/"), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "anthropic-beta": "oauth-2025-04-20",
      "anthropic-version": "2023-06-01",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "claude-haiku-5-5",
      max_tokens: 1,
      system: "You are Claude Code, Anthropic's official CLI for Claude.",
      messages: [{ role: "user", content: "." }],
    }),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 401) return { state: "sign-in-refused", retryAfterMs: null };
  const limits = SETUP_TOKEN_WINDOWS.flatMap(([key, label]) => {
    const used = Number(response.headers.get(`anthropic-ratelimit-unified-${key}-utilization`));
    const reset = Number(response.headers.get(`anthropic-ratelimit-unified-${key}-reset`));
    if (
      !response.headers.has(`anthropic-ratelimit-unified-${key}-utilization`) ||
      !Number.isFinite(used)
    )
      return [];
    return [
      {
        window: label,
        usedPercent: Math.round(used * 100),
        resetsAt: Number.isFinite(reset) && reset > 0 ? reset * 1000 : null,
      },
    ];
  });
  if (limits.length > 0) return { state: "ok", limits };
  if (!response.ok) return usageHttpError(response.status);
  return {
    state: "unavailable",
    code: "no-access",
    message: "Usage not available for this sign-in",
  };
}
