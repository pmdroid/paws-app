import { createHash } from "node:crypto";
import type { Db, MetricMinuteRow } from "../db";
import { journal, journalCaught } from "../journal";
import { BUCKET_BOUNDS_MS, incrementCounter } from "../metrics";
import {
  type Exporter,
  type ItemTrace,
  type JsonValue,
  type MonitoringHandle,
  type MonitoringLog,
  type MonitoringResult,
  type MonitoringSettings,
  type MonitoringSignal,
  type PluginFact,
} from "../plugins";
import { sendJournalLines } from "./journal";
import { markTracesSince } from "./traces";

export type TelemetrySignal = MonitoringSignal;
const SIGNALS: readonly TelemetrySignal[] = ["metrics", "logs", "traces"];
const EXPORT_TIMEOUT_MS = 10_000;
// Why: An exporter that keeps its own limit answers first, so a slow collector is counted once.
const ANSWER_TIMEOUT_MS = 15_000;
const MAX_QUEUE = 2048;
const HOUR_MS = 3_600_000;
const JOURNAL_EVERY_MS = 60_000;

export type TelemetryStatus = {
  error: string | null;
} & Record<TelemetrySignal, { lastExportAt: number | null; failuresLastHour: number }>;

/* Invariant: The values of the plugin that exports, with its defaults, and its secrets. */
export type SavedMonitoring = Readonly<{
  values: Readonly<Record<string, JsonValue>>;
  secrets: ReadonlyMap<string, string>;
}>;

export type Telemetry = {
  settings(): MonitoringSettings;
  exportMetricMinutes(rows: readonly MetricMinuteRow[]): void;
  sendLogs(records: readonly MonitoringLog[]): void;
  apply(settings: MonitoringSettings, headerValue: string | null): Promise<void>;
  /* Why: A monitoring plugin can start, change or stop while Paws runs. */
  use(exporter: Exporter | null): void;
  refresh(store: Db, saved: () => Promise<SavedMonitoring>): Promise<void>;
  status(): TelemetryStatus;
  flush(signal?: TelemetrySignal): Promise<boolean>;
  sendAlerts(records: readonly MonitoringLog[]): Promise<boolean>;
  sendTrace(trace: ItemTrace): Promise<boolean>;
  shutdown(): Promise<void>;
};

export type TelemetryOptions = {
  version: string;
  instanceId: string;
  // Invariant: Null when no monitoring plugin runs. Paws then sends nothing.
  exporter: Exporter | null;
  answerTimeoutMs?: number;
  countFailure?: (signal: TelemetrySignal) => void;
  now?: () => number;
};

function fingerprint(settings: MonitoringSettings, header: string | null): string {
  const digest = header === null ? null : createHash("sha256").update(header).digest("hex");
  return JSON.stringify([settings, digest]);
}

/* Invariant: Holds until a plugin's settings are read, and for each setting that a plugin leaves out. */
const NOTHING_SENT: MonitoringSettings = {
  enabled: false,
  endpoint: "",
  environment: "",
  metrics: { enabled: false, intervalMinutes: 1, durations: "histogram" },
  alerts: { enabled: false, minSeverity: "warning", sendCleared: true },
  items: { enabled: false, scope: "all", includeRepositoryAndRunner: true },
  journal: { enabled: false, minLevel: "warning" },
  traces: { enabled: false, which: "all", detail: "stages_and_checks", slowHours: 4 },
  connection: { protocol: "http/protobuf", headerName: "Authorization", temporality: "delta" },
};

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

const stamp = (at: number) => `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
/* Why: The plugin's page shows how the export goes. Only core knows it, because it counts every answer. */
export function telemetryFacts(telemetry: Pick<Telemetry, "settings" | "status">): PluginFact[] {
  const { enabled, metrics, alerts, items, journal: lines, traces } = telemetry.settings();
  if (!enabled) return [];
  const { error, ...status } = telemetry.status();
  if (error !== null) return [{ name: "Problem", text: error }];
  const signals = [
    ["Metrics", metrics.enabled, status.metrics],
    ["Logs", alerts.enabled || items.enabled || lines.enabled, status.logs],
    ["Traces", traces.enabled, status.traces],
  ] as const;
  return signals.flatMap(([name, on, { lastExportAt, failuresLastHour }]) => {
    if (!on) return [];
    const last = lastExportAt === null ? "Nothing sent yet" : `Last sent at ${stamp(lastExportAt)}`;
    const failed = failuresLastHour ? `, ${failuresLastHour} failed in the last hour` : "";
    return [{ name, text: last + failed }];
  });
}

const NO_ADDRESS = "Nothing is sent, because the address is missing.";
const OFF: MonitoringHandle = {
  metrics() {},
  logs() {},
  alerts: async () => false,
  trace: async () => false,
  flush: async () => false,
  close: async () => {},
};

export function createTelemetry(options: TelemetryOptions): Telemetry {
  const monitoringOf = (exporter: Exporter | null) => {
    if (exporter && !exporter.monitoring)
      throw new Error(`Exporter "${exporter.definition.name}" does not export monitoring.`);
    return exporter?.monitoring ?? null;
  };
  let monitoring = monitoringOf(options.exporter);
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
  let reads = 0;
  let current = NOTHING_SENT;
  let header: string | null = null;
  let active = OFF;
  let stopJournal: (() => void) | undefined;
  const turnOff = () => {
    stopJournal?.();
    stopJournal = undefined;
    close(active);
    active = OFF;
  };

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
    settings: () => current,
    exportMetricMinutes: (rows) => hand("metrics", () => active.metrics(rows)),
    sendLogs: (records) => hand("logs", () => active.logs(records)),
    async apply(settings, headerValue) {
      applied = fingerprint(settings, headerValue);
      const mine = ++generation;
      turnOff();
      current = settings;
      header = headerValue;
      loadError = null;
      if (!settings.enabled || !monitoring) return;
      if (settings.endpoint === "") {
        loadError = NO_ADDRESS;
        return;
      }
      const { endpoint, environment, metrics, items, alerts, traces } = settings;
      const { protocol, headerName, temporality } = settings.connection;
      const { intervalMinutes, durations } = metrics;
      const exporter = monitoring;
      if (settings.journal.enabled) stopJournal = sendJournalLines(telemetry, settings.journal);
      const opening = Promise.try(() =>
        exporter.open({
          endpoint,
          protocol,
          headers: headerValue ? { [headerName]: headerValue } : {},
          timeoutMs: EXPORT_TIMEOUT_MS,
          queueLimit: MAX_QUEUE,
          version: options.version,
          instanceId: options.instanceId,
          environment,
          metrics: { intervalMinutes, temporality, durations, bucketBoundsMs: BUCKET_BOUNDS_MS },
          signals: {
            metrics: metrics.enabled,
            logs: items.enabled || settings.journal.enabled,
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
    use(exporter) {
      const next = monitoringOf(exporter);
      if (next === monitoring) return;
      reads++;
      generation++;
      turnOff();
      monitoring = next;
      applied = undefined;
      current = NOTHING_SENT;
      loadError = null;
    },
    async refresh(store, saved) {
      const mine = ++reads;
      const { values, secrets } = await saved();
      // Why: A read that started later saw at least the same saves.
      if (mine !== reads) return;
      const settings = { ...NOTHING_SENT, ...values } as MonitoringSettings;
      const headerValue = secrets.get("header") ?? null;
      if (fingerprint(settings, headerValue) === applied) return;
      const applying = telemetry.apply(settings, headerValue);
      try {
        await markTracesSince(store, settings, now());
      } catch (error) {
        applied = undefined;
        throw error;
      }
      await applying;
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
      reads++;
      generation++;
      turnOff();
    },
  };
  return telemetry;
}
