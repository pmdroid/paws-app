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

/* Why: What an exporter with `monitoring` declares as its settings. Core reads them from the plugin's saved values to choose what is sent, and sends the secret "header" under `connection.headerName`. */
export type MonitoringSettings = Readonly<{
  enabled: boolean;
  endpoint: string;
  environment: string;
  metrics: Readonly<{
    enabled: boolean;
    intervalMinutes: 1 | 5 | 15;
    durations: "histogram" | "average";
  }>;
  alerts: Readonly<{
    enabled: boolean;
    minSeverity: "info" | "warning" | "critical";
    sendCleared: boolean;
  }>;
  items: Readonly<{
    enabled: boolean;
    scope: "all" | "final" | "failures_and_questions";
    includeRepositoryAndRunner: boolean;
  }>;
  traces: Readonly<{
    enabled: boolean;
    which: "all" | "failed_or_slow" | "sample_25";
    detail: "stages_and_checks" | "stages";
    slowHours: 4 | 8 | 24;
  }>;
  connection: Readonly<{
    protocol: "http/protobuf" | "http/json" | "grpc";
    headerName: string;
    temporality: "delta" | "cumulative";
  }>;
}>;

export type MonitoringOptions = Readonly<{
  endpoint: string;
  protocol: MonitoringSettings["connection"]["protocol"];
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
  monitoring?: Readonly<{ open(options: MonitoringOptions): Promise<MonitoringHandle> }>;
}> &
  Partial<PluginActions>;
