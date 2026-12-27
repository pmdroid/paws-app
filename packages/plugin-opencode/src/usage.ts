import {
  credentialJson,
  usageHttpError,
  usageTokenExpired,
  type AgentCredential,
  type AgentUsageResult,
} from "../../../src/plugins/api";
import { z } from "zod";

const resetTime = z
  .union([z.string(), z.number().finite()])
  .nullish()
  .transform((value) => {
    if (value == null) return null;
    const time =
      typeof value === "number" ? (value < 1e12 ? value * 1000 : value) : Date.parse(value);
    return Number.isFinite(time) ? time : null;
  });

const goWindow = z.object({
  status: z.string().nullish(),
  percent: z.number().finite(),
  resetsAt: resetTime,
});
const goUsage = z.object({
  usage: z.object({
    rolling: goWindow.nullish(),
    weekly: goWindow.nullish(),
    monthly: goWindow.nullish(),
  }),
});
const budgets = z.array(
  z.object({
    limitDollars: z.number().finite(),
    spentDollars: z.number().finite(),
    resetsAt: resetTime,
  }),
);
const oauth = z.object({
  access: z.string().min(1),
  expires: z.number().finite(),
  metadata: z.object({ orgID: z.string().nullish() }).nullish(),
});

export async function opencodeUsage(
  credential: AgentCredential,
  now: () => number,
  origin = "https://opencode.ai",
): Promise<AgentUsageResult> {
  const auth = oauth.parse(credentialJson(credential, ".paws/opencode-credential.json"));
  if (auth.expires <= now()) return usageTokenExpired;
  const get = (path: string) =>
    fetch(new URL(path, origin + "/"), {
      headers: {
        accept: "application/json",
        Authorization: `Bearer ${auth.access}`,
        ...(auth.metadata?.orgID ? { "x-opencode-org-id": auth.metadata.orgID } : {}),
      },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  const go = await get("zen/go/v1/usage");
  // Why: OpenCode refuses a usage read for reasons that do not stop work, so it never counts as a refused sign-in.
  if (go.status === 401) return usageTokenExpired;
  if (go.ok) {
    const { rolling, weekly, monthly } = goUsage.parse(await go.json()).usage;
    return {
      state: "ok",
      limits: (
        [
          ["5-hour", rolling],
          ["Weekly", weekly],
          ["Monthly", monthly],
        ] as const
      ).flatMap(([label, w]) =>
        w
          ? [
              {
                window: label,
                usedPercent: w.status === "rate-limited" ? 100 : w.percent,
                resetsAt: w.resetsAt,
              },
            ]
          : [],
      ),
    };
  }
  if (go.status !== 403) return usageHttpError(go.status);
  const response = await get("console/api/policies/current-budgets");
  if (response.status === 401) return usageTokenExpired;
  if (response.status === 403) return { state: "ok", limits: [] };
  if (!response.ok) return usageHttpError(response.status);
  return {
    state: "ok",
    limits: budgets
      .parse(await response.json())
      .filter((budget) => budget.limitDollars > 0)
      .map((budget) => ({
        window: "Monthly budget",
        usedPercent: Math.min(100, (budget.spentDollars / budget.limitDollars) * 100),
        resetsAt: budget.resetsAt,
      })),
  };
}
