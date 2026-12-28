import {
  credentialJson,
  usageHttpError,
  usageTokenExpired,
  type AgentCredential,
  type AgentUsageResult,
} from "../../../src/plugins/api";
import { z } from "zod";
import { GROK_BUILD_CREDENTIAL_PATH, grokBuildCredential } from "./credential";

const resetTime = z
  .union([z.string(), z.number().finite()])
  .nullish()
  .transform((value) => {
    if (value == null) return null;
    const time =
      typeof value === "number" ? (value < 1e12 ? value * 1000 : value) : Date.parse(value);
    return Number.isFinite(time) ? time : null;
  });

const billing = z.object({
  config: z.object({
    credit_usage_percent: z.number().finite(),
    current_period: z.object({ period_type: z.string().nullish(), end: resetTime }).nullish(),
  }),
});

export async function grokBuildUsage(
  credential: AgentCredential,
  now: () => number,
  origin = "https://cli-chat-proxy.grok.com",
): Promise<AgentUsageResult> {
  const stored = grokBuildCredential.parse(credentialJson(credential, GROK_BUILD_CREDENTIAL_PATH));
  if (stored.expires <= now()) return usageTokenExpired;
  const url = new URL("v1/billing", origin + "/");
  url.searchParams.set("format", "credits");
  const response = await fetch(url, {
    headers: {
      accept: "application/json",
      Authorization: `Bearer ${stored.access}`,
      "X-XAI-Token-Auth": "xai-grok-cli",
      ...(stored.userId ? { "x-userid": stored.userId } : {}),
      "x-grok-client-version": "paws",
    },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 401) return usageTokenExpired;
  if (!response.ok) return usageHttpError(response.status);
  const { config } = billing.parse(await response.json());
  return {
    state: "ok",
    limits: [
      {
        window:
          config.current_period?.period_type === "USAGE_PERIOD_TYPE_WEEKLY" ? "Weekly" : "Monthly",
        usedPercent: config.credit_usage_percent,
        resetsAt: config.current_period?.end ?? null,
      },
    ],
  };
}
