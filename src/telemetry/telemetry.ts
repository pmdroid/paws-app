import { createHash } from "node:crypto";
import type { Db, MetricMinuteRow } from "../db";
import { journal, journalCaught } from "../journal";
import { BUCKET_BOUNDS_MS, incrementCounter } from "../metrics";
import {
  type Exporter,
  type ItemTrace,
  type MonitoringConnection,
  type MonitoringHandle,
  type MonitoringLog,
  type MonitoringResult,
  type MonitoringSignal,
} from "../plugins";
import {
  DEFAULT_TELEMETRY_SETTINGS,
  parseTelemetrySettings,
  readTelemetrySettings,
  telemetryHeader,
  type TelemetrySettings,
} from "./settings";

export type TelemetrySignal = MonitoringSignal;
const SIGNALS: readonly TelemetrySignal[] = ["metrics", "logs", "traces"];
const EXPORT_TIMEOUT_MS = 10_000;
// Why: An exporter that keeps its own limit answers first, so a slow collector is counted once.
const ANSWER_TIMEOUT_MS = 15_000;
const MAX_QUEUE = 2048;
const HOUR_MS = 3_600_000;
const JOURNAL_EVERY_MS = 60_000;

export type TelemetryCheck = { ok: true } | { ok: false; status: number | null; error: string };
export type TelemetryStatus = {
  error: string | null;
} & Record<TelemetrySignal, { lastExportAt: number | null; failuresLastHour: number }>;

export type Telemetry = {
  available: boolean;
  settings(): TelemetrySettings;
  exportMetricMinutes(rows: readonly MetricMinuteRow[]): void;
  sendLogs(records: readonly MonitoringLog[]): void;
  apply(settings: TelemetrySettings, headerValue: string | null): Promise<void>;
  refresh(store: Db, home: string): Promise<void>;
  check(settings: TelemetrySettings, headerValue: string | null): Promise<TelemetryCheck>;
  status(): TelemetryStatus;
  flush(signal?: TelemetrySignal): Promise<boolean>;
  sendAlerts(records: readonly MonitoringLog[]): Promise<boolean>;
  sendTrace(trace: ItemTrace): Promise<boolean>;
  shutdown(): Promise<void>;
};

export type TelemetryOptions = {
  version: string;
  instanceId: string;
  /* Invariant: Null when no monitoring plugin runs. The settings and the header then stay as they are. */
  exporter: Exporter | null;
  answerTimeoutMs?: number;
  countFailure?: (signal: TelemetrySignal) => void;
  now?: () => number;
};

function fingerprint(settings: TelemetrySettings, header: string | null): string {
  const digest = header === null ? null : createHash("sha256").update(header).digest("hex");
  return JSON.stringify([parseTelemetrySettings(settings), digest]);
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const redact = (text: string, headerValue: string | null) =>
  (headerValue ? [headerValue, ...headerValue.split(/\s+/)] : [])
    .map((secret) => secret.replace(/\s+/g, " ").trim())
    .filter((secret) => secret.length > 0)
    .sort((a, b) => b.length - a.length)
    .reduce((rest, secret) => rest.replaceAll(secret, "[redacted]"), text);
type Failure = Extract<MonitoringResult, { ok: false }>;
const failure = (error: unknown): Failure => ({ ok: false, error: message(error), status: null });
const exportMessage = ({ error, body = "" }: Failure, headerValue: string | null) => {
  const reason = redact(error, headerValue);
  const answer = redact(body.replace(/\s+/g, " "), headerValue).trim().slice(0, 300);
  return answer ? `${reason}: ${answer}` : reason;
};

export const NOT_RUNNING = "The OpenTelemetry plugin isn't running.";
const OFF: MonitoringHandle = {
  metrics() {},
  logs() {},
  alerts: async () => false,
  trace: async () => false,
  flush: async () => false,
  close: async () => {},
};

export function createTelemetry(options: TelemetryOptions): Telemetry {
  const monitoring = options.exporter?.monitoring ?? null;
  if (options.exporter && !monitoring)
    throw new Error(`Exporter "${options.exporter.definition.name}" does not export monitoring.`);
  const answerTimeoutMs = options.answerTimeoutMs ?? ANSWER_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const countFailure =
    options.countFailure ??
    ((signal: TelemetrySignal) => incrementCounter("telemetry.export_failed", { signal }));
  const lastExportAt: Record<TelemetrySignal, number | null> = {
    metrics: null,
    logs: null,
    traces: null,
  };
  const failures: Record<TelemetrySignal, number[]> = { metrics: [], logs: [], traces: [] };
  const journaledAt: Record<TelemetrySignal, number> = { metrics: 0, logs: 0, traces: 0 };
  let loadError: string | null = null;
  let generation = 0;
  let applied: string | undefined;
  let refreshing = false;
  let current = DEFAULT_TELEMETRY_SETTINGS;
  let header: string | null = null;
  let active = OFF;

  const prune = (signal: TelemetrySignal) => {
    const since = now() - HOUR_MS;
    failures[signal] = failures[signal].filter((at) => at > since).slice(-10_000);
  };
  const record = (
    signal: TelemetrySignal,
    result: MonitoringResult,
    headerValue: string | null,
  ) => {
    if (result.ok) {
      lastExportAt[signal] = now();
      return;
    }
    failures[signal].push(now());
    prune(signal);
    countFailure(signal);
    if (now() - journaledAt[signal] < JOURNAL_EVERY_MS) return;
    journaledAt[signal] = now();
    journal(`OTLP ${signal} export failed: ${exportMessage(result, headerValue)}`);
  };
  const connection = (
    settings: TelemetrySettings,
    headerValue: string | null,
  ): MonitoringConnection => ({
    endpoint: settings.endpoint,
    protocol: settings.protocol,
    headers: headerValue ? { [settings.headerName]: headerValue } : {},
    timeoutMs: EXPORT_TIMEOUT_MS,
    queueLimit: MAX_QUEUE,
    version: options.version,
    instanceId: options.instanceId,
    environment: settings.environment,
    metrics: { ...settings.metrics, bucketBoundsMs: BUCKET_BOUNDS_MS },
  });
  const answered = async <T>(ask: () => Promise<T>): Promise<T> => {
    const late = Promise.withResolvers<never>();
    const timer = setTimeout(
      () => late.reject(new Error("The exporter did not answer in time.")),
      answerTimeoutMs,
    );
    try {
      return await Promise.race([ask(), late.promise]);
    } finally {
      clearTimeout(timer);
    }
  };
  const close = (handle: MonitoringHandle) => {
    const headerValue = header;
    Promise.try(() => handle.close()).catch((error) =>
      journalCaught(redact(message(error), headerValue), "telemetry.close", null),
    );
  };
  const sent = async (signal: TelemetrySignal, send: () => Promise<boolean>) => {
    const headerValue = header;
    try {
      return await answered(send);
    } catch (error) {
      record(signal, failure(error), headerValue);
      return false;
    }
  };
  const hand = (signal: TelemetrySignal, give: () => void | Promise<void>) => {
    const headerValue = header;
    Promise.try(give).catch((error) => record(signal, failure(error), headerValue));
  };

  const telemetry: Telemetry = {
    available: monitoring !== null,
    settings: () => current,
    exportMetricMinutes: (rows) => hand("metrics", () => active.metrics(rows)),
    sendLogs: (records) => hand("logs", () => active.logs(records)),
    async apply(settings, headerValue) {
      applied = fingerprint(settings, headerValue);
      const mine = ++generation;
      close(active);
      active = OFF;
      current = settings;
      header = headerValue;
      loadError = null;
      if (!settings.enabled) return;
      if (!monitoring) {
        loadError = NOT_RUNNING;
        return journal(
          "The OpenTelemetry export has stopped: its plugin isn't running. Install @pmdroid/paws-plugin-opentelemetry under Workspace › Plugins and restart Paws.",
        );
      }
      const { metrics, items, alerts, traces } = settings;
      const opening = Promise.try(() =>
        monitoring.open({
          ...connection(settings, headerValue),
          signals: {
            metrics: metrics.enabled,
            logs: items.enabled,
            alerts: alerts.enabled,
            traces: traces.enabled,
          },
          onResult: (signal, result) => record(signal, result, headerValue),
        }),
      );
      // Why: Paws doesn't wait for a slow exporter, but still uses it once it is open.
      const opened = opening.then((handle) => {
        if (mine !== generation) return close(handle);
        active = handle;
        loadError = null;
      });
      try {
        await answered(() => opened);
      } catch (error) {
        if (mine === generation) loadError = redact(message(error), headerValue);
      }
    },
    async refresh(store, home) {
      if (refreshing) return;
      refreshing = true;
      const before = generation;
      try {
        const settings = await readTelemetrySettings(store);
        if (before !== generation) return;
        const headerValue = telemetryHeader.read(home);
        if (fingerprint(settings, headerValue) !== applied)
          await telemetry.apply(settings, headerValue);
      } finally {
        refreshing = false;
      }
    },
    async check(settings, headerValue) {
      if (!monitoring) return { ok: false, status: null, error: NOT_RUNNING };
      const result = await answered(() =>
        monitoring.check(connection(settings, headerValue)),
      ).catch(failure);
      if (result.ok) return { ok: true };
      return { ok: false, status: result.status, error: exportMessage(result, headerValue) };
    },
    status() {
      const signals = SIGNALS.map((signal) => {
        prune(signal);
        const entry = {
          lastExportAt: lastExportAt[signal],
          failuresLastHour: failures[signal].length,
        };
        return [signal, entry] as const;
      });
      return { error: loadError, ...Object.fromEntries(signals) } as TelemetryStatus;
    },
    flush: (signal) =>
      answered(() => active.flush(signal)).catch((error: unknown) => {
        journalCaught(redact(message(error), header), "telemetry.flush", null);
        return false;
      }),
    sendAlerts: (records) => sent("logs", () => active.alerts(records)),
    async sendTrace(trace) {
      const to = active;
      // Why: New settings close the old connection, which may drop what it still holds. Sending again is safer than losing it.
      return (await sent("traces", () => to.trace(trace))) && to === active;
    },
    async shutdown() {
      generation++;
      close(active);
      active = OFF;
    },
  };
  return telemetry;
}
