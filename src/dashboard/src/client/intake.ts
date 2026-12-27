import { linearBudgetIsLow } from "../../../core";
import type { StatusLinearBudget, StatusLinearWebhook } from "../contract";
import { ago, esc, utcClock } from "./format";
import { ChevronDown } from "lucide-react";
import { routeHref } from "./route";
import { icon } from "./work-pages";

export function linearBudgetAlerts(
  budget: StatusLinearBudget | null | undefined,
  now: number,
): { holdUntil: string | null; low: boolean } {
  if (!budget) return { holdUntil: null, low: false };
  return {
    holdUntil: budget.holdUntil && Date.parse(budget.holdUntil) > now ? budget.holdUntil : null,
    low: linearBudgetIsLow(
      {
        ...budget,
        requestsResetMs: budget.resetAt === null ? null : Date.parse(budget.resetAt),
      },
      now,
    ),
  };
}

export function renderIntakeAlerts(data: {
  generatedAt: string;
  linearBudget?: StatusLinearBudget | null;
  linearWebhook?: StatusLinearWebhook | null;
}): string {
  const budget = data.linearBudget;
  const webhook = data.linearWebhook;
  const now = Date.parse(data.generatedAt);
  const { holdUntil, low } = linearBudgetAlerts(budget, now);
  if (!webhook && !holdUntil && !low) return "";
  return `<section class="overview-intake-alerts" role="alert" aria-label="Issue tracker alerts">
    ${webhook ? webhookNotice(webhook, data.generatedAt) : ""}
    ${holdUntil ? `<p>Linear rate limit: waiting until ${esc(utcClock(holdUntil))} UTC</p>` : ""}
    ${low ? `<p>Linear request budget is low. ${esc(linearBudgetText(budget))}</p>` : ""}
  </section>`;
}

function webhookNotice(webhook: StatusLinearWebhook, now: string): string {
  const polling = webhook.warning.includes("polling every minute");
  const headline = polling
    ? "Linear webhooks are delayed. Paws is polling every minute."
    : "Linear webhooks are delayed.";
  const reason = polling ? "" : webhook.warning + " ";
  const elapsed = ago(webhook.lastVerifiedAt, now);
  const href = routeHref({ view: "workspace", page: "integrations" });
  return `<details id="overview-webhook"><summary>${icon(ChevronDown)}${headline}</summary>
    <p>${esc(`${reason}Last confirmed delivery was ${elapsed}. ${webhook.fix}`)} <a href="${href}">Open integrations</a></p>
  </details>`;
}

function linearBudgetText(budget?: StatusLinearBudget | null): string {
  if (budget?.requestsRemaining == null) return "";
  const limit = budget.requestsLimit === null ? "" : ` of ${budget.requestsLimit}`;
  return `${budget.requestsRemaining}${limit} requests left this hour`;
}

