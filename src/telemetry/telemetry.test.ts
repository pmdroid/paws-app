import { expect, test } from "bun:test";
import { ExportResultCode, type ExportResult } from "@opentelemetry/core";
import { InMemoryLogRecordExporter } from "@opentelemetry/sdk-logs";
import { AggregationTemporality, InMemoryMetricExporter } from "@opentelemetry/sdk-metrics";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import {
  createOpenTelemetryExporter,
  type ExporterConfig,
  type ExporterLoaders,
  type ExporterSet,
} from "../../test/plugin-sources";
import { MONITORING_DEFAULTS, monitoringSettings } from "../../test/monitoring-settings";
import type { JsonValue, MonitoringOptions } from "../plugins";
import { createTelemetry, telemetryFacts, type TelemetrySignal } from ".";

type Protocol = MonitoringOptions["protocol"];

const METRIC = {
  ...{ minute: 0, name: "x", labels: {}, count: 1, sum: 1, max: 1 },
  ...{ buckets: null, gauge: null },
};
const TRACE = {
  traceId: "0".repeat(31) + "1",
  root: { name: "item", start: 1, end: 2, attributes: {} },
  spans: [],
};

function fakes(fail?: ExportResult) {
  const made: { protocol: Protocol; signal: string; config: ExporterConfig }[] = [];
  const memory = {
    metrics: new InMemoryMetricExporter(AggregationTemporality.DELTA),
    logs: new InMemoryLogRecordExporter(),
    traces: new InMemorySpanExporter(),
  };
  const failing = <T extends object>(exporter: T): T =>
    fail === undefined
      ? exporter
      : Object.assign(Object.create(exporter) as T, {
          export: (_items: unknown, done: (result: ExportResult) => void) => done(fail),
        });
  const set = (protocol: Protocol): ExporterSet => ({
    metrics: (config) => (
      made.push({ protocol, signal: "metrics", config }),
      failing(memory.metrics)
    ),
    logs: (config) => (made.push({ protocol, signal: "logs", config }), failing(memory.logs)),
    traces: (config) => (made.push({ protocol, signal: "traces", config }), failing(memory.traces)),
  });
  const loaders: ExporterLoaders = {
    "http/protobuf": async () => set("http/protobuf"),
    "http/json": async () => set("http/json"),
    grpc: async () => set("grpc"),
  };
  return { made, memory, loaders };
}

const on = monitoringSettings;
/* Why: Send test is a button of the plugin, so it doesn't go through the running export. */
const sendTest = async (loaders: ExporterLoaders, values: object, header?: string) => {
  const result = await createOpenTelemetryExporter(loaders).runAction!("test", {
    ...{ workspaceId: "workspace", userId: "admin", repository: null },
    ...{ signal: new AbortController().signal, fetch: globalThis.fetch },
    values: { endpoint: "https://otel.example.com", ...values } as Record<string, JsonValue>,
    secrets: new Map(header === undefined ? [] : [["header", header]]),
  });
  if (result.kind !== "status") throw new Error(`Send test answered ${result.kind}.`);
  return { state: result.state, text: result.facts[0]?.text };
};

function telemetry(loaders: ExporterLoaders) {
  const failed: TelemetrySignal[] = [];
  const handle = createTelemetry({
    version: "git:abc",
    instanceId: "paws.example.com",
    exporter: createOpenTelemetryExporter(loaders),
    countFailure: (signal) => failed.push(signal),
  });
  return { handle, failed };
}

test("off by default: the emitters are no-ops and nothing is built or sent", async () => {
  const { made, memory, loaders } = fakes();
  const { handle } = telemetry(loaders);
  await handle.apply(MONITORING_DEFAULTS, "secret");
  handle.exportMetricMinutes([METRIC]);
  handle.sendLogs([{ body: "x", attributes: {} }]);
  await handle.sendTrace(TRACE);
  await handle.flush();
  expect(made).toEqual([]);
  expect(memory.logs.getFinishedLogRecords()).toEqual([]);
  expect(handle.status()).toEqual({
    error: null,
    metrics: { lastExportAt: null, failuresLastHour: 0 },
    logs: { lastExportAt: null, failuresLastHour: 0 },
    traces: { lastExportAt: null, failuresLastHour: 0 },
  });
});

test("a missing address sends nothing and says why", async () => {
  const { made, loaders } = fakes();
  const { handle } = telemetry(loaders);
  await handle.apply(on({ endpoint: "" }), "secret");
  expect(made).toEqual([]);
  expect(telemetryFacts(handle)).toEqual([
    { name: "Problem", text: "Nothing is sent, because the address is missing." },
  ]);
  await handle.apply(MONITORING_DEFAULTS, null);
  expect(telemetryFacts(handle)).toEqual([]);
});

test("each protocol picks its own exporter and Send test reports success", async () => {
  for (const protocol of ["http/protobuf", "http/json", "grpc"] as const) {
    const { made, memory, loaders } = fakes();
    const connection = { protocol, headerName: "x-key", temporality: "cumulative" };
    expect(await sendTest(loaders, { connection }, "Bearer t")).toEqual({
      state: "working",
      text: "The test metric arrived. Nothing was saved.",
    });
    expect(made).toEqual([
      {
        protocol,
        signal: "metrics",
        config: {
          url: "https://otel.example.com",
          headers: { "x-key": "Bearer t" },
          timeoutMillis: 10_000,
          temporality: "cumulative",
        },
      },
    ]);
    const exported = memory.metrics.getMetrics()[0]!;
    expect(exported.resource.attributes).toMatchObject({ "service.name": "paws" });
    expect(exported.scopeMetrics[0]!.metrics[0]!.descriptor.name).toBe("paws.telemetry.check");
  }
});

test("Send test needs an address, and an empty header goes without one", async () => {
  const { made, loaders } = fakes();
  expect(await sendTest(loaders, { endpoint: "" }, "secret")).toEqual({
    state: "unreachable",
    text: "Enter an address first.",
  });
  expect(made).toEqual([]);
  expect(await sendTest(loaders, {})).toMatchObject({ state: "working" });
  expect(made[0]!.config.headers).toEqual({});
});

test("a refused Send test shows the collector's response body", async () => {
  const refused = (code: number | string, data?: string) => {
    const error = Object.assign(new Error("Bad Request"), { code, data });
    return sendTest(fakes({ code: ExportResultCode.FAILED, error }).loaders, {});
  };
  expect(await refused(400, "invalid\n  temporality")).toEqual({
    state: "limited",
    text: "Bad Request (400): invalid temporality",
  });
  expect(await refused(401, "x".repeat(400))).toEqual({
    state: "rejected",
    text: `Bad Request (401): ${"x".repeat(300)}`,
  });
  expect(await refused("ECONNREFUSED")).toEqual({ state: "unreachable", text: "Bad Request" });
  const broken = { ...fakes().loaders, grpc: () => Promise.reject(new Error("no grpc")) };
  const connection = { ...MONITORING_DEFAULTS.connection, protocol: "grpc" };
  expect(await sendTest(broken, { connection })).toEqual({
    state: "unreachable",
    text: "The grpc exporter could not load: no grpc",
  });
});

test("a failing transport counts the failure and never throws to the caller", async () => {
  const error = Object.assign(new Error("Unauthorized"), { code: 401 });
  const { loaders } = fakes({ code: ExportResultCode.FAILED, error });
  const { handle, failed } = telemetry(loaders);
  await handle.apply(on({ traces: { enabled: true } }), null);
  handle.sendLogs([{ body: "alert", attributes: {} }]);
  await handle.sendTrace(TRACE);
  await handle.flush();
  expect(failed.sort()).toEqual(["logs", "traces"]);
  expect(handle.status().logs.failuresLastHour).toBe(1);
  expect(handle.status().traces.failuresLastHour).toBe(1);
});

test("turning export off drops queued records and an exporter that cannot load is reported", async () => {
  const { memory, loaders } = fakes();
  const { handle } = telemetry(loaders);
  await handle.apply(on(), null);
  handle.sendLogs([{ body: "kept", attributes: {} }]);
  await handle.flush();
  expect(memory.logs.getFinishedLogRecords().map((r) => r.body)).toEqual(["kept"]);
  expect(handle.status().logs.lastExportAt).not.toBeNull();
  handle.sendLogs([{ body: "dropped", attributes: {} }]);
  await handle.apply(on({ enabled: false }), null);
  handle.sendLogs([{ body: "after", attributes: {} }]);
  await handle.flush();
  expect(memory.logs.getFinishedLogRecords().map((r) => r.body)).toEqual(["kept"]);
  const broken = { ...fakes().loaders, grpc: () => Promise.reject(new Error("no grpc")) };
  const grpc = telemetry(broken).handle;
  await grpc.apply(on({ connection: { protocol: "grpc" } }), null);
  expect(grpc.status().error).toBe("The grpc exporter could not load: no grpc");
});
