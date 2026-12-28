import type { StatusLinearWebhook } from "../contract";
import { ago, esc } from "./format";
import { ChevronDown } from "lucide-react";
import { routeHref } from "./route";
import { icon } from "./work-pages";

export function renderIntakeAlerts(data: {
  generatedAt: string;
  linearWebhook?: StatusLinearWebhook | null;
}): string {
  const webhook = data.linearWebhook;
  if (!webhook) return "";
  return `<section class="overview-intake-alerts" role="alert" aria-label="Issue tracker alerts">
    ${webhookNotice(webhook, data.generatedAt)}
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
