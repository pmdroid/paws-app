import { SeverityNumber, context, trace, type LogRecord, type Tracer } from "@opentelemetry/api";
import { ExportResultCode, type ExportResult } from "@opentelemetry/core";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  BatchLogRecordProcessor,
  LoggerProvider,
  type ReadableLogRecord,
} from "@opentelemetry/sdk-logs";
import { MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { BatchSpanProcessor, RandomIdGenerator, TracerProvider } from "@opentelemetry/sdk-trace";
import type {
  ItemTrace,
  MonitoringHandle,
  MonitoringLog,
  MonitoringOptions,
  MonitoringResult,
  MonitoringSignal,
} from "../../../src/plugins/api";
import {
  OTLP_EXPORTERS,
  type ExporterConfig,
  type ExporterLoaders,
  type ExporterSet,
} from "./exporters";
import { createMinuteProducer, type MinuteTotals } from "./minutes";

const SEVERITY = {
  critical: [SeverityNumber.ERROR, "ERROR"],
  error: [SeverityNumber.ERROR, "ERROR"],
  warning: [SeverityNumber.WARN, "WARN"],
  info: [SeverityNumber.INFO, "INFO"],
  debug: [SeverityNumber.DEBUG, "DEBUG"],
} as const;

type Sender = { export(items: unknown, done: (result: ExportResult) => void): void };

export const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function plainResult({ code, error }: ExportResult): MonitoringResult {
  if (code === ExportResultCode.SUCCESS) return { ok: true };
  const { code: status, data } = (error ?? {}) as { code?: unknown; data?: unknown };
  return {
    ok: false,
    error: message(error ?? "unknown error"),
    status: typeof status === "number" ? status : null,
    ...(typeof data === "string" ? { body: data } : {}),
  };
}

export function tracked<T extends object>(
  inner: T,
  onResult: (result: MonitoringResult) => void,
  closed: () => boolean,
): T {
  return new Proxy(inner, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (key !== "export") return typeof value === "function" ? value.bind(target) : value;
      return (items: unknown, done: (result: ExportResult) => void) => {
        if (closed())
          return done({ code: ExportResultCode.FAILED, error: new Error("Export is off.") });
        const finish = (result: ExportResult) => {
          onResult(plainResult(result));
          done(result);
        };
        try {
          (target as unknown as Sender).export(items, finish);
        } catch (error) {
          finish({ code: ExportResultCode.FAILED, error: error as Error });
        }
      };
    },
  });
}

const resourceOf = ({ version, instanceId, environment }: MonitoringOptions) =>
  resourceFromAttributes({
    "service.name": "paws",
    "service.version": version,
    "service.instance.id": instanceId,
    ...(environment === "" ? {} : { "deployment.environment": environment }),
  });

const configOf = (options: MonitoringOptions): ExporterConfig => ({
  url: options.endpoint,
  headers: { ...options.headers },
  timeoutMillis: options.timeoutMs,
  temporality: options.metrics.temporality,
});

export async function load(protocol: keyof ExporterLoaders, loaders: ExporterLoaders) {
  try {
    return await loaders[protocol]();
  } catch (error) {
    throw new Error(`The ${protocol} exporter could not load: ${message(error)}`, { cause: error });
  }
}

function logRecord({ event, at, severity, body, attributes }: MonitoringLog): LogRecord {
  return {
    ...(event === undefined ? {} : { eventName: event }),
    ...(at === undefined ? {} : { timestamp: at }),
    ...(severity === undefined
      ? {}
      : { severityNumber: SEVERITY[severity][0], severityText: SEVERITY[severity][1] }),
    body,
    attributes: { ...attributes },
  };
}

export async function openConnection(
  options: MonitoringOptions,
  totals: MinuteTotals,
  loaders: ExporterLoaders = OTLP_EXPORTERS,
): Promise<MonitoringHandle> {
  const set = await load(options.protocol, loaders);
  try {
    return connect(options, totals, set);
  } catch (error) {
    throw new Error(`OTLP export could not start: ${message(error)}`, { cause: error });
  }
}

function connect(
  options: MonitoringOptions,
  totals: MinuteTotals,
  set: ExporterSet,
): MonitoringHandle {
  const { signals, onResult, version, timeoutMs } = options;
  let closed = false;
  const config = configOf(options);
  const resource = resourceOf(options);
  const track = <T extends object>(exporter: T, signal: MonitoringSignal) =>
    tracked(
      exporter,
      (result) => onResult(signal, result),
      () => closed,
    );
  const limits = { exportTimeoutMillis: timeoutMs, maxQueueSize: options.queueLimit };
  const providers: {
    signal: MonitoringSignal;
    provider: { forceFlush(): Promise<void>; shutdown(): Promise<void> };
  }[] = [];
  const flush = async (signal?: MonitoringSignal) => {
    const flushing = providers.filter((p) => signal === undefined || p.signal === signal);
    const results = await Promise.allSettled(flushing.map((p) => p.provider.forceFlush()));
    return flushing.length > 0 && results.every(({ status }) => status === "fulfilled");
  };
  const handle: MonitoringHandle = {
    metrics() {},
    logs() {},
    alerts: async () => false,
    trace: async () => false,
    flush,
    async close() {
      closed = true;
      await Promise.all(providers.map(({ provider }) => provider.shutdown()));
    },
  };

  if (signals.metrics) {
    const minutes = createMinuteProducer(
      options.metrics,
      resource,
      { name: "paws", version },
      totals,
    );
    const reader = new PeriodicExportingMetricReader({
      metricProducers: [minutes.producer],
      exporter: track(set.metrics(config), "metrics"),
      exportIntervalMillis: options.metrics.intervalMinutes * 60_000,
      exportTimeoutMillis: timeoutMs,
    });
    providers.push({
      signal: "metrics",
      provider: new MeterProvider({ resource, readers: [reader] }),
    });
    handle.metrics = (rows) => (closed ? undefined : minutes.add(rows));
  }
  if (signals.logs) {
    const exporter = track(set.logs(config), "logs");
    const provider = new LoggerProvider({
      resource,
      processors: [new BatchLogRecordProcessor({ exporter, ...limits })],
    });
    providers.push({ signal: "logs", provider });
    const logger = provider.getLogger("paws", version);
    handle.logs = (records) => {
      for (const record of records) logger.emit(logRecord(record));
    };
  }
  if (signals.alerts) {
    const exporter = track(set.logs(config), "logs");
    const captured: ReadableLogRecord[] = [];
    const logger = new LoggerProvider({
      resource,
      processors: [
        {
          onEmit: (record) => captured.push(record as unknown as ReadableLogRecord),
          forceFlush: async () => {},
          shutdown: async () => {},
        },
      ],
    }).getLogger("paws", version);
    handle.alerts = (records) => {
      for (const record of records) logger.emit(logRecord(record));
      const batch = captured.splice(0);
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), timeoutMs);
        exporter.export(batch, (result) => {
          clearTimeout(timer);
          resolve(result.code === ExportResultCode.SUCCESS);
        });
      });
    };
  }
  if (signals.traces) {
    let traceId: string | null = null;
    const random = new RandomIdGenerator();
    const provider = new TracerProvider({
      resource,
      idGenerator: {
        generateTraceId: () => traceId ?? random.generateTraceId(),
        generateSpanId: () => random.generateSpanId(),
      },
      spanProcessors: [
        new BatchSpanProcessor({ exporter: track(set.traces(config), "traces"), ...limits }),
      ],
    });
    providers.push({ signal: "traces", provider });
    const tracer = provider.getTracer("paws", version);
    handle.trace = (item) => {
      traceId = item.traceId;
      try {
        emitTrace(tracer, item);
      } finally {
        traceId = null;
      }
      return flush("traces");
    };
  }
  return handle;
}

function emitTrace(tracer: Tracer, { root, spans }: ItemTrace) {
  const start = (span: ItemTrace["root"]) => ({
    startTime: span.start,
    attributes: { ...span.attributes },
  });
  const item = tracer.startSpan(root.name, { ...start(root), root: true });
  const parent = trace.setSpan(context.active(), item);
  for (const span of spans) tracer.startSpan(span.name, start(span), parent).end(span.end);
  item.end(root.end);
}
