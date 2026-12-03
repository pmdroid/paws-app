import { SeverityNumber, type LogRecord } from "@opentelemetry/api";
import {
  enqueueOutboxOnceSteps,
  exportedAlertsSteps,
  firstWorkspaceIdSteps,
  deliveredAlertEventsSteps,
  observeAlertsSteps,
  pendingAlertEventsSteps,
  type Db,
  pruneAlertEventsSteps,
  type ExportedAlertRow,
} from "../db";
import { dashboardUrl } from "../dashboard-links";
import type { SlackAlertPost } from "../slack";
import type { Telemetry } from "../telemetry";
import { readAlerts, type AlertSeverity } from "./alerts";
import { alertKind } from "./kinds";

export const ALERTS_EXPORT_JOB = "alerts.export";
export const ALERTS_EXPORT_EVERY_MS = 60_000;
export const ALERTS_EXPORT_MAX_RECORDS = 200;

const RANK: Record<AlertSeverity, number> = { info: 0, warning: 1, critical: 2 };
type AlertFilter = { minSeverity: AlertSeverity; sendCleared: boolean };
type SlackDestination = AlertFilter & {
  enabled: boolean;
  channelId: string | null;
  workspaceId?: string;
};

function shouldSend(
  row: ExportedAlertRow & { event: string },
  filter: AlertFilter,
  muted: ReadonlySet<string>,
): boolean {
  return (
    !muted.has(alertKind(row.key)) &&
    (RANK[row.severity as AlertSeverity] ?? 0) >= RANK[filter.minSeverity] &&
    (filter.sendCleared || row.event !== "paws.alert.cleared")
  );
}

const mrkdwn = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function slackText(row: ExportedAlertRow & { event: string; observedAt: number }, origin: string) {
  const title = mrkdwn(row.title);
  if (row.event === "paws.alert.cleared") {
    const seconds = Math.max(0, Math.floor((row.observedAt - row.since) / 1000));
    const minutes = Math.floor(seconds / 60);
    const duration = minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
    return `*Cleared* · ${title}\nOpen for ${duration}`;
  }
  const since = new Date(row.since).toISOString().slice(0, 19).replace("T", " ");
  const severity = row.severity.charAt(0).toUpperCase() + row.severity.slice(1);
  return `*${severity}* · ${title}\n${mrkdwn(row.detail)}\nSince ${since} UTC · <${dashboardUrl(origin)}|Open alerts>`;
}

async function exportSlackAlerts(
  db: Db,
  slack: SlackDestination,
  origin: string,
  muted: ReadonlySet<string>,
  now: number,
) {
  await db.transaction(function* (q) {
    const pending = yield* pendingAlertEventsSteps(q, "slack", ALERTS_EXPORT_MAX_RECORDS);
    const channelId = slack.enabled ? slack.channelId : null;
    const workspaceId =
      channelId && pending.length ? (slack.workspaceId ?? (yield* firstWorkspaceIdSteps(q))) : null;
    for (const row of pending) {
      if (!workspaceId || !channelId || !shouldSend(row, slack, muted)) continue;
      const payload: SlackAlertPost = {
        kind: "alert",
        workspaceId,
        channelId,
        text: slackText(row, origin),
      };
      yield* enqueueOutboxOnceSteps(q, {
        target: "slack",
        op: "chat.postMessage",
        idempotencyKey: `slack:alert:${row.eventId}`,
        payload,
        now,
      });
    }
    yield* deliveredAlertEventsSteps(
      q,
      "slack",
      pending.map((row) => row.id),
    );
  });
}

const OTLP_SEVERITY: Record<string, [SeverityNumber, string]> = {
  critical: [SeverityNumber.ERROR, "ERROR"],
  warning: [SeverityNumber.WARN, "WARN"],
  info: [SeverityNumber.INFO, "INFO"],
};

const eventId = (event: string, alert: ExportedAlertRow) => `${event}:${alert.key}:${alert.since}`;

const logRecord = (event: string, alert: ExportedAlertRow, now: number): LogRecord => {
  const [severityNumber, severityText] = OTLP_SEVERITY[alert.severity] ?? OTLP_SEVERITY.info!;
  return {
    eventName: event,
    timestamp: now,
    severityNumber,
    severityText,
    body: alert.title,
    attributes: {
      "paws.alert.event_id": eventId(event, alert),
      "paws.alert.key": alert.key,
      "paws.alert.title": alert.title,
      "paws.alert.since": alert.since,
      "paws.alert.count": alert.count,
    },
  };
};

export async function exportAlerts(
  db: Db,
  telemetry: Telemetry,
  now = Date.now(),
  muted: readonly string[] = [],
  slack?: { settings: SlackDestination; origin: string; agents?: Parameters<typeof readAlerts>[3] },
): Promise<void> {
  const open = new Map<string, ExportedAlertRow>();
  const workspaceId = slack?.settings.workspaceId;
  for (const alert of await readAlerts(db, now, undefined, slack?.agents, workspaceId))
    open.set(alert.id, {
      key: alert.id,
      severity: alert.severity,
      title: alert.title,
      detail: alert.detail,
      since: alert.since,
      count: alert.count ?? 0,
    });
  const stored = await db.run((q) => exportedAlertsSteps(q));
  const known = new Set(stored.map((row) => row.key));
  const raised = [...open.values()].filter((alert) => !known.has(alert.key));
  const gone = stored.filter((row) => !open.has(row.key));
  const events = [
    ...raised.map((alert) => ({ ...alert, event: "paws.alert.raised" })),
    ...gone.map((row) => ({
      ...row,
      event: "paws.alert.cleared",
    })),
  ].map((row) => ({ ...row, eventId: eventId(row.event, row) }));
  await db.run((q) =>
    observeAlertsSteps(q, {
      raised,
      gone: gone.map((row) => row.key),
      events,
      now,
    }),
  );
  const settings = telemetry.settings();
  const enabled = settings.enabled && settings.alerts.enabled;
  const mutedKinds = new Set(muted);
  if (slack) await exportSlackAlerts(db, slack.settings, slack.origin, mutedKinds, now);
  const destinations = [...(enabled ? ["otlp"] : []), ...(slack ? ["slack"] : [])];
  await db.run((q) => pruneAlertEventsSteps(q, destinations, now - 7 * 24 * 60 * 60_000));
  if (!enabled) return;
  const pending = await db.run((q) =>
    pendingAlertEventsSteps(q, "otlp", ALERTS_EXPORT_MAX_RECORDS),
  );
  const send: typeof pending = [];
  const skipped: number[] = [];
  for (const row of pending) {
    if (!shouldSend(row, settings.alerts, mutedKinds)) skipped.push(row.id);
    else send.push(row);
  }
  if (skipped.length) await db.run((q) => deliveredAlertEventsSteps(q, "otlp", skipped));
  if (send.length === 0) return;
  if (!(await telemetry.sendAlerts(send.map((row) => logRecord(row.event, row, now))))) return;
  await db.run((q) =>
    deliveredAlertEventsSteps(
      q,
      "otlp",
      send.map((row) => row.id),
    ),
  );
}
