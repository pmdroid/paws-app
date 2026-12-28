import { pluginHref } from "./route";
import { journalCaught } from "../journal";
import { ago, esc } from "./format";
import { settingsStatus } from "./settings-markup";
import { settingsRow } from "./ui/design-markup";

export const ALERTS_API_PATH = "/api/alerts";

const SEVERITIES = ["critical", "warning", "info"] as const;

export type HealthAlertSeverity = (typeof SEVERITIES)[number];

export interface HealthAlert {
  id: string;
  severity: HealthAlertSeverity;
  title: string;
  detail: string;
  since: number;
  count?: number;
  /* Invariant: The plugin whose page helps with this alert. */
  plugin?: string;
}

function readAlert(input: unknown): HealthAlert | null {
  if (typeof input !== "object" || input === null) return null;
  const entry = input as Record<string, unknown>;
  const severity = SEVERITIES.find((value) => value === entry.severity);
  if (
    severity === undefined ||
    typeof entry.id !== "string" ||
    typeof entry.title !== "string" ||
    typeof entry.detail !== "string" ||
    typeof entry.since !== "number" ||
    (entry.count !== undefined && typeof entry.count !== "number")
  )
    return null;
  return {
    id: entry.id,
    severity,
    title: entry.title,
    detail: entry.detail,
    since: entry.since,
    ...(typeof entry.count === "number" ? { count: entry.count } : {}),
    ...(typeof entry.plugin === "string" ? { plugin: entry.plugin } : {}),
  };
}

export function parseHealthAlerts(input: unknown): HealthAlert[] {
  if (!Array.isArray(input)) return [];
  return input.flatMap((entry) => {
    const alert = readAlert(entry);
    return alert === null ? [] : [alert];
  });
}

export async function readHealthAlerts(): Promise<HealthAlert[] | null> {
  try {
    const response = await fetch(ALERTS_API_PATH, {
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (!response.ok) return null;
    const body: unknown = await response.json();
    return Array.isArray(body) ? parseHealthAlerts(body) : null;
  } catch (caught) {
    journalCaught(caught, "healthAlerts.read", null);
    return null;
  }
}

const SEVERITY = {
  critical: ["bad", "Critical"],
  warning: ["attention", "Warning"],
  info: ["off", "Info"],
} as const;

function row(alert: HealthAlert, now: string): string {
  const since = Number.isFinite(alert.since) ? ago(new Date(alert.since).toISOString(), now) : "";
  const facts = [
    since ? `Since ${since}` : "",
    alert.count === undefined ? "" : `count ${alert.count}`,
  ]
    .filter(Boolean)
    .join(" · ");
  const [state, label] = SEVERITY[alert.severity];
  return `<div role="listitem" data-severity="${alert.severity}" data-alert="${esc(alert.id)}">${settingsRow(
    { label: alert.title, hint: facts },
    `${settingsStatus(state, label)}<div class="whitespace-pre-wrap">${esc(alert.detail)}</div>${alert.plugin ? `<div><a href="${esc(pluginHref(alert.plugin))}">Open the plugin</a></div>` : ""}`,
  )}</div>`;
}

export function renderHealthAlerts(
  alerts: readonly HealthAlert[] | undefined,
  now: string,
): string {
  if (!alerts?.length) return "";
  return `<div role="alert" aria-label="Active alerts"><div role="list">${alerts.map((alert) => row(alert, now)).join("")}</div></div>`;
}
