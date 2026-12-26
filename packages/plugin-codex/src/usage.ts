import {
  credentialJson,
  usageHttpError,
  usageTokenExpired,
  type AgentCredential,
  type AgentUsageResult,
} from "../../../src/plugins/api";
import { z } from "zod";

const RETRY_AFTER_REFUSAL_MS = 300_000;
const window = z.object({
  used_percent: z.number().finite(),
  reset_at: z.number().finite().nullable(),
  limit_window_seconds: z.number().positive(),
});
const rateLimit = z.object({
  primary_window: window.nullish(),
  secondary_window: window.nullish(),
});
const usage = z.object({
  rate_limit: rateLimit.nullish(),
  additional_rate_limits: z
    .array(z.object({ limit_name: z.string(), rate_limit: rateLimit.nullish() }))
    .nullish(),
});

function windowName(seconds: number) {
  if (seconds === 18000) return "5-hour";
  if (seconds === 604800) return "Weekly";
  return `${seconds / 60} minutes`;
}

export async function codexUsage(
  credential: AgentCredential,
  now: () => number,
  origin = "https://chatgpt.com/backend-api",
): Promise<AgentUsageResult> {
  const { tokens } = z
    .object({ tokens: z.object({ access_token: z.string(), account_id: z.string().nullish() }) })
    .parse(credentialJson(credential, ".codex/auth.json"));
  const { exp } = z
    .object({ exp: z.number() })
    .parse(
      JSON.parse(Buffer.from(tokens.access_token.split(".")[1] ?? "", "base64url").toString()),
    );
  if (exp * 1000 <= now()) return usageTokenExpired;
  const response = await fetch(new URL("wham/usage", origin + "/"), {
    headers: {
      "Content-Type": "application/json",
      "User-Agent": "codex-cli",
      Authorization: `Bearer ${tokens.access_token}`,
      ...(tokens.account_id ? { "ChatGPT-Account-Id": tokens.account_id } : {}),
    },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 401)
    return { state: "sign-in-refused", retryAfterMs: RETRY_AFTER_REFUSAL_MS };
  if (!response.ok) return usageHttpError(response.status);
  const body = usage.parse(await response.json());
  const rates = [
    { name: "", rate: body.rate_limit },
    ...(body.additional_rate_limits ?? []).map((extra) => ({
      name: extra.limit_name + " ",
      rate: extra.rate_limit,
    })),
  ];
  return {
    state: "ok",
    limits: rates.flatMap(({ name, rate }) =>
      [rate?.primary_window, rate?.secondary_window].flatMap((w) =>
        w
          ? [
              {
                window: name + windowName(w.limit_window_seconds),
                usedPercent: w.used_percent,
                resetsAt: w.reset_at === null ? null : w.reset_at * 1000,
              },
            ]
          : [],
      ),
    ),
  };
}
