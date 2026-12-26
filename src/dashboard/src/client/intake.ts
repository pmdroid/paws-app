import { linearBudgetIsLow } from "../../../core";
import type { StatusIntakeEntry, StatusLinearBudget, StatusLinearWebhook } from "../contract";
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
  intake?: StatusIntakeEntry[];
  linearBudget?: StatusLinearBudget | null;
  linearWebhook?: StatusLinearWebhook | null;
}): string {
  const waiting = data.intake ?? [];
  const budget = data.linearBudget;
  const webhook = data.linearWebhook;
  const now = Date.parse(data.generatedAt);
  const { holdUntil, low } = linearBudgetAlerts(budget, now);
  if (!waiting.length && !webhook && !holdUntil && !low) return "";
  return `<section class="overview-intake-alerts" role="alert" aria-label="Linear and intake alerts">
    ${waiting.length ? `<details id="overview-intake-waiting"><summary>${esc(summary(waiting, now, holdUntil))}</summary><ul class="overview-intake-list" role="list">${waiting.map((entry) => row(entry, now)).join("")}</ul></details>` : ""}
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

function summary(waiting: StatusIntakeEntry[], now: number, holdUntil: string | null): string {
  const oldest = Date.parse(waiting[0]!.receivedAt);
  const ready = Math.min(
    ...waiting.map((entry) => (entry.nextAttemptAt ? Date.parse(entry.nextAttemptAt) : now)),
  );
  const next = Math.max(ready, holdUntil ? Date.parse(holdUntil) : now);
  return `Intake: ${waiting.length} waiting, oldest ${span(now - oldest)}, ${next > now ? `next in ${span(next - now)}` : "next now"}`;
}

function linearBudgetText(budget?: StatusLinearBudget | null): string {
  if (budget?.requestsRemaining == null) return "";
  const limit = budget.requestsLimit === null ? "" : ` of ${budget.requestsLimit}`;
  return `${budget.requestsRemaining}${limit} requests left this hour`;
}

function row(entry: StatusIntakeEntry, now: number): string {
  const retry = entry.nextAttemptAt ? Date.parse(entry.nextAttemptAt) - now : 0;
  const facts = [
    `Waiting ${span(now - Date.parse(entry.receivedAt))}`,
    ...(entry.attempts
      ? [`${entry.attempts} failed attempt${entry.attempts === 1 ? "" : "s"}`]
      : []),
    ...(retry > 0 ? [`retry in ${span(retry)}`] : []),
  ];
  return `<li class="intake-row"><div><div><span class="lin-id">${esc(entry.issue)}</span>${entry.title ? ` <b>${esc(entry.title)}</b>` : ""}</div><p>${esc(facts.join(" · "))}</p>${entry.lastError ? `<p>Last error: ${esc(entry.lastError)}</p>` : ""}</div></li>`;
}

function span(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 120 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
}
