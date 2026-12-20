import { SeverityNumber, type LogRecord } from "@opentelemetry/api";
import { z } from "zod";
import {
  exportedAlertsSteps,
  deliveredAlertEventsSteps,
  observeAlertsSteps,
  pendingAlertEventsSteps,
  type Db,
  pruneAlertEventsSteps,
  readSetting,
  type ExportedAlertRow,
} from "../db";
import type { Telemetry } from "../telemetry";
import { readAlerts, type AlertSeverity } from "./alerts";

export const ALERTS_EXPORT_JOB = "alerts.export";
export const ALERTS_EXPORT_EVERY_MS = 60_000;
export const ALERTS_EXPORT_MAX_RECORDS = 200;

const RANK: Record<AlertSeverity, number> = { info: 0, warning: 1, critical: 2 };
type AlertFilter = { minSeverity: AlertSeverity; sendCleared: boolean };

function shouldSend(row: ExportedAlertRow & { event: string }, filter: AlertFilter): boolean {
  return (
    (RANK[row.severity as AlertSeverity] ?? 0) >= RANK[filter.minSeverity] &&
    (filter.sendCleared || row.event !== "paws.alert.cleared")
  );
}

// Older Paws saved alert settings, with the admin's workspace, under this key. The export
// still reads that workspace; any other stored field, such as the retired `muted`, is ignored.
const STORED_ALERT_SETTINGS_KEY = "settings.alerts";
const storedAlertSettings = z.object({ workspaceId: z.string().optional() });

/** The workspace stored with the saved alert settings, if any, that scopes the alert export. */
export async function readAlertExportWorkspaceId(db: Db): Promise<string | undefined> {
  const stored = await readSetting(db, STORED_ALERT_SETTINGS_KEY);
  if (stored === null) return undefined;
  const parsed = storedAlertSettings.safeParse(JSON.parse(stored));
  return parsed.success ? parsed.data.workspaceId : undefined;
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
  options?: { workspaceId?: string; agents?: Parameters<typeof readAlerts>[3] },
): Promise<void> {
  const open = new Map<string, ExportedAlertRow>();
  const workspaceId = options?.workspaceId;
  for (const alert of await readAlerts(db, now, undefined, options?.agents, workspaceId))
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
  const destinations = enabled ? ["otlp"] : [];
  await db.run((q) => pruneAlertEventsSteps(q, destinations, now - 7 * 24 * 60 * 60_000));
  if (!enabled) return;
  const pending = await db.run((q) =>
    pendingAlertEventsSteps(q, "otlp", ALERTS_EXPORT_MAX_RECORDS),
  );
  const send: typeof pending = [];
  const skipped: number[] = [];
  for (const row of pending) {
    if (!shouldSend(row, settings.alerts)) skipped.push(row.id);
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
