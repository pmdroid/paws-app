import type { StatusTrackerAlert } from "../contract";
import { ago, esc } from "./format";
import { ChevronDown } from "lucide-react";
import { routeHref } from "./route";
import { icon } from "./work-pages";

export function renderIntakeAlerts(data: {
  generatedAt: string;
  trackerAlerts?: readonly StatusTrackerAlert[];
}): string {
  const alerts = data.trackerAlerts ?? [];
  if (!alerts.length) return "";
  return `<section class="overview-intake-alerts" role="alert" aria-label="Issue tracker alerts">
    ${alerts.map((alert) => trackerNotice(alert, data.generatedAt)).join("")}
  </section>`;
}

function trackerNotice({ id, label, text, fix, lastOkAt }: StatusTrackerAlert, now: string) {
  const last = lastOkAt === null ? "" : `Last confirmed delivery was ${ago(lastOkAt, now)}.`;
  const href = routeHref({ view: "workspace", page: "plugins", plugin: id });
  return `<details data-tracker-alert="${esc(id)}"><summary>${icon(ChevronDown)}${esc(text)}</summary>
    <p>${esc([last, fix].filter(Boolean).join(" "))} <a href="${href}">Open ${esc(label)}</a></p>
  </details>`;
}
