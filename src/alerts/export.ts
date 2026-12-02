import { SeverityNumber, type LogRecord } from "@opentelemetry/api";
import {
  exportedAlertsSteps,
  deliveredAlertEventsSteps,
  observeAlertsSteps,
  pendingAlertEventsSteps,
  type Db,
  pruneAlertEventsSteps,
  type ExportedAlertRow,
} from "../db";
import type { Telemetry } from "../telemetry";
import { readAlerts, type AlertSeverity } from "./alerts";
import { alertKind } from "./kinds";

export const ALERTS_EXPORT_JOB = "alerts.export";
export const ALERTS_EXPORT_EVERY_MS = 60_000;
export const ALERTS_EXPORT_MAX_RECORDS = 200;

const RANK: Record<AlertSeverity, number> = { info: 0, warning: 1, critical: 2 };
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
): Promise<void> {
  const open = new Map<string, ExportedAlertRow>();
  for (const alert of await readAlerts(db, now))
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
  await db.run((q) =>
    pruneAlertEventsSteps(q, enabled ? ["otlp"] : [], now - 7 * 24 * 60 * 60_000),
  );
  if (!enabled) return;
  const pending = await db.run((q) =>
    pendingAlertEventsSteps(q, "otlp", ALERTS_EXPORT_MAX_RECORDS),
  );
  const mutedKinds = new Set(muted);
  const send: typeof pending = [];
  const skipped: number[] = [];
  for (const row of pending) {
    if (
      mutedKinds.has(alertKind(row.key)) ||
      (RANK[row.severity as AlertSeverity] ?? 0) < RANK[settings.alerts.minSeverity] ||
      (!settings.alerts.sendCleared && row.event === "paws.alert.cleared")
    )
      skipped.push(row.id);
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
