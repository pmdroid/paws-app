import { linearBudgetIsLow } from "../../../core";
import type { StatusIntakeEntry, StatusLinearBudget, StatusLinearWebhook } from "../contract";
import { esc, utcClock } from "./format";

/** An active rate-limit hold and whether the request budget is low, on Overview and Performance. */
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
    ${webhook ? `<p>${esc(`${webhook.warning} Last verified delivery ${span(now - Date.parse(webhook.lastVerifiedAt))} ago. ${webhook.fix}`)}</p>` : ""}
    ${holdUntil ? `<p>Linear rate limit: waiting until ${esc(utcClock(holdUntil))} UTC</p>` : ""}
    ${low ? `<p>Linear request budget is low. ${esc(linearBudgetText(budget))}</p>` : ""}
  </section>`;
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
