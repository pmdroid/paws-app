import type { PluginActions, PluginDefinition } from "./api";

export type CostTable = "agent_usage" | "infra_cost";
export type CostColumn = Readonly<{
  name: string;
  type: "boolean" | "int64" | "string" | "date" | "timestamp";
}>;
/* Invariant: int64 values are bigint, date and timestamp values are epoch milliseconds. */
export type CostValue = null | boolean | number | bigint | string;

/* Why: Core reads the rows, keeps the schedule, the run history and the storage key, and uploads what `send` gets. The exporter only turns rows into its file format. */
export type CostExportBatch = Readonly<{
  table: CostTable;
  workspaceId: string;
  day: string;
  columns: readonly CostColumn[];
  rows: AsyncIterable<readonly CostValue[]>;
  signal: AbortSignal;
  send(file: Blob): Promise<void>;
}>;

/* Invariant: Every time below is epoch milliseconds. */
export type MetricMinute = Readonly<{
  minute: number;
  name: string;
  labels: Readonly<Record<string, string>>;
  count: number;
  sum: number;
  max: number;
  /* Invariant: One more entry than `bucketBoundsMs`. Null when the metric isn't a duration. */
  buckets: readonly number[] | null;
  gauge: number | null;
}>;

export type MonitoringAttributes = Readonly<Record<string, string | number | boolean>>;

export type MonitoringLog = Readonly<{
  body: string;
  attributes: MonitoringAttributes;
  event?: string;
  at?: number;
  severity?: "info" | "warning" | "critical";
}>;

export type TraceSpan = Readonly<{
  name: string;
  start: number;
  end: number;
  attributes: MonitoringAttributes;
}>;

/* Invariant: One finished item. `traceId` is 32 hex digits and stays the same when a trace is sent again. */
export type ItemTrace = Readonly<{ traceId: string; root: TraceSpan; spans: readonly TraceSpan[] }>;

export type MonitoringSignal = "metrics" | "logs" | "traces";
/* Security: `body` is what the collector answered. Core removes the header value before anyone sees it. */
export type MonitoringResult =
  | Readonly<{ ok: true }>
  | Readonly<{ ok: false; error: string; status: number | null; body?: string }>;

export type MonitoringConnection = Readonly<{
  endpoint: string;
  protocol: "http/protobuf" | "http/json" | "grpc";
  headers: Readonly<Record<string, string>>;
  timeoutMs: number;
  queueLimit: number;
  version: string;
  instanceId: string;
  environment: string;
  metrics: Readonly<{
    intervalMinutes: number;
    temporality: "delta" | "cumulative";
    durations: "histogram" | "average";
    bucketBoundsMs: readonly number[];
  }>;
}>;

export type MonitoringOptions = MonitoringConnection &
  Readonly<{
    signals: Readonly<Record<MonitoringSignal | "alerts", boolean>>;
    /* Invariant: Called once for each request to the collector. Alerts report as logs. */
    onResult(signal: MonitoringSignal, result: MonitoringResult): void;
  }>;

/* Why: Core decides what is sent and remembers what was. True from `alerts` and `trace` means that the collector took it, and false or an error that core sends it again. After `close` nothing more leaves. */
export type MonitoringHandle = {
  metrics(rows: readonly MetricMinute[]): void | Promise<void>;
  logs(records: readonly MonitoringLog[]): void | Promise<void>;
  alerts(records: readonly MonitoringLog[]): Promise<boolean>;
  trace(item: ItemTrace): Promise<boolean>;
  flush(signal?: MonitoringSignal): Promise<boolean>;
  close(): Promise<void>;
};

export type Exporter = Readonly<{
  definition: PluginDefinition & Readonly<{ kind: "exporter" }>;
  /* Invariant: A workspace switches this export on with the setting `enabled`, a boolean that the plugin declares. Core answers the buttons `check` and `run`, if the plugin declares them, and shows the latest runs. `run` exports as many days as the setting `days` says. */
  costs?: Readonly<{ extension: string; export(batch: CostExportBatch): Promise<void> }>;
  monitoring?: Readonly<{
    open(options: MonitoringOptions): Promise<MonitoringHandle>;
    check(connection: MonitoringConnection): Promise<MonitoringResult>;
  }>;
}> &
  Partial<PluginActions>;
