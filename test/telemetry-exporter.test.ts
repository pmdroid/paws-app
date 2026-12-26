import { afterEach, expect, test } from "bun:test";
import { exportAlerts } from "../src/alerts";
import { insertMetricMinutesSteps, onCommittedTransition, applyWorkItemEvent } from "../src/db";
import { setJournalSink } from "../src/journal";
import { createMetricsRecorder } from "../src/metrics";
import { createFakeExporter } from "../src/plugins";
import {
  createTelemetry,
  exportItemTraces,
  itemTransitionLogs,
  parseTelemetrySettings,
} from "../src/telemetry";
import { tempStore } from "./pglite";
import { insertWorkItem, withoutForeignKeys } from "./pglite-fixtures";
import { waitFor } from "./wait-for";

const MINUTE = 60_000;
const NOW = Date.UTC(2026, 11, 1, 10, 0, 0);
const HEADER = "Bearer s3cret-value";
const settings = parseTelemetrySettings({
  enabled: true,
  endpoint: "https://otel.example.com",
  environment: "test",
  traces: { enabled: true },
});
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const done of cleanup.splice(0).reverse()) await done();
});

async function setup(answerTimeoutMs?: number) {
  const lines: string[] = [];
  cleanup.push(setJournalSink((line) => void lines.push(line)));
  const { db, close } = await tempStore();
  cleanup.push(close);
  await withoutForeignKeys(db);
  const exporter = createFakeExporter();
  const failed: string[] = [];
  const telemetry = createTelemetry({
    version: "v1",
    instanceId: "paws.test",
    exporter,
    countFailure: (signal) => failed.push(signal),
    ...(answerTimeoutMs === undefined ? {} : { answerTimeoutMs }),
  });
  await telemetry.apply(settings, HEADER);
  const raiseAlert = () =>
    db.run((q) =>
      insertMetricMinutesSteps(q, [
        {
          ...{ name: "http.request", count: 30, sum: 30, max: 1, buckets: null, gauge: null },
          minute: NOW - MINUTE,
          labels: { route: "/v1/heartbeat", method: "POST", status_class: "4xx" },
        },
      ]),
    );
  return { db, exporter, telemetry, failed, lines, raiseAlert };
}

test("an exporter gets metric minutes, transitions, alerts, item traces and the check as plain data", async () => {
  const { db, exporter, telemetry, raiseAlert } = await setup();
  const { received } = exporter;
  const recorder = createMetricsRecorder({ now: () => NOW });
  recorder.setGauge("jobs.queue_depth", { queue: "merge" }, 7);
  telemetry.exportMetricMinutes(recorder.drain(NOW + MINUTE));
  expect(received.metrics).toMatchObject([
    { minute: NOW, name: "jobs.queue_depth", labels: { queue: "merge" }, gauge: 7 },
  ]);

  cleanup.push(onCommittedTransition(itemTransitionLogs(telemetry)));
  await insertWorkItem(db, "PAS-1");
  await applyWorkItemEvent(db, "PAS-1", "dispatched");
  expect(received.logs).toMatchObject([
    { body: "paws.item.transition", attributes: { "paws.issue": "PAS-1", "paws.to": "running" } },
  ]);

  await applyWorkItemEvent(db, "PAS-1", "run_failed");
  expect(await exportItemTraces(db, telemetry, 1)).toBe(1);
  expect(received.traces).toMatchObject([
    { root: { name: "paws.item", attributes: { "paws.item.state": "failed" } } },
  ]);
  expect(received.traces[0]!.traceId).toMatch(/^[0-9a-f]{32}$/);

  await raiseAlert();
  await exportAlerts(db, telemetry, NOW);
  expect(received.alerts).toMatchObject([
    { event: "paws.alert.raised", at: NOW, severity: "critical" },
  ]);
  expect(await telemetry.check(settings, HEADER)).toEqual({ ok: true });
  expect(received.checks).toMatchObject([
    {
      ...{ endpoint: "https://otel.example.com", protocol: "http/protobuf", environment: "test" },
      ...{ headers: { Authorization: HEADER }, timeoutMs: 10_000, queueLimit: 2048 },
      metrics: { intervalMinutes: 1, temporality: "delta", durations: "histogram" },
    },
  ]);
  // Invariant: Nothing that went to the exporter is a class instance, so any package can read it.
  expect(structuredClone(received)).toStrictEqual(received);
  await telemetry.shutdown();
  expect(exporter.stopped).toBe(true);
});

test("an exporter that hangs is given up, shown and sent the same data again", async () => {
  const { db, exporter, telemetry, failed, lines, raiseAlert } = await setup(5);
  exporter.hang = true;
  await raiseAlert();
  await insertWorkItem(db, "PAS-1");
  await exportAlerts(db, telemetry, NOW);
  await applyWorkItemEvent(db, "PAS-1", "dispatched");
  await applyWorkItemEvent(db, "PAS-1", "run_failed");
  expect(await exportItemTraces(db, telemetry, 1)).toBe(0);
  expect(failed).toEqual(["logs", "traces"]);
  expect(telemetry.status()).toMatchObject({
    logs: { lastExportAt: null, failuresLastHour: 1 },
    traces: { lastExportAt: null, failuresLastHour: 1 },
  });
  expect(lines.filter((line) => line.includes("did not answer in time"))).toHaveLength(2);
  expect(await telemetry.check(settings, HEADER)).toEqual({
    ...{ ok: false, status: null, error: "The exporter did not answer in time." },
  });

  exporter.hang = false;
  await exportAlerts(db, telemetry, NOW);
  expect(await exportItemTraces(db, telemetry, 1)).toBe(1);
  expect(exporter.received.alerts).toHaveLength(1);
  expect(exporter.received.traces).toHaveLength(1);
});

test("a refused export never shows the header value, wherever the exporter puts it", async () => {
  const { exporter, telemetry, lines } = await setup();
  exporter.answer = { ok: false, error: `No: ${HEADER}`, status: 401, body: `token ${HEADER}` };
  expect(await telemetry.sendAlerts([{ body: "a", attributes: {} }])).toBe(false);
  expect(await telemetry.check(settings, HEADER)).toEqual({
    ...{ ok: false, status: 401, error: "No: [redacted]: token [redacted]" },
  });
  expect(lines.join("\n")).toContain("OTLP logs export failed: No: [redacted]");
  expect(lines.join("\n")).not.toContain("s3cret");
});

test("an exporter that can't open is shown, and one that opens late is used unless the settings changed", async () => {
  const exporter = createFakeExporter();
  const { open } = exporter.monitoring;
  const opens: PromiseWithResolvers<void>[] = [];
  const telemetry = createTelemetry({
    ...{ version: "v1", instanceId: "paws.test", answerTimeoutMs: 5 },
    exporter: {
      ...exporter,
      monitoring: {
        ...exporter.monitoring,
        open(options) {
          const turn = Promise.withResolvers<void>();
          if (opens.push(turn) === 1) throw new Error(`cannot use ${HEADER}`);
          return turn.promise.then(() => open(options));
        },
      },
    },
  });
  await telemetry.apply(settings, HEADER);
  expect(telemetry.status().error).toBe("cannot use [redacted]");
  await telemetry.apply(settings, HEADER);
  expect(telemetry.status().error).toBe("The exporter did not answer in time.");
  await telemetry.apply(settings, HEADER);
  opens[1]!.resolve();
  await waitFor(() => exporter.stopped);
  expect(await telemetry.sendAlerts([{ body: "a", attributes: {} }])).toBe(false);
  opens[2]!.resolve();
  await waitFor(() => telemetry.status().error === null);
  expect(await telemetry.sendAlerts([{ body: "a", attributes: {} }])).toBe(true);
});

test("an exporter that throws while it takes data is counted and never stops Paws", async () => {
  const lines: string[] = [];
  cleanup.push(setJournalSink((line) => void lines.push(line)));
  const exporter = createFakeExporter();
  const { open } = exporter.monitoring;
  const broken = async () => {
    throw new Error(`broken ${HEADER.split(" ")[1]}`);
  };
  const telemetry = createTelemetry({
    ...{ version: "v1", instanceId: "paws.test", countFailure() {} },
    exporter: {
      ...exporter,
      monitoring: {
        ...exporter.monitoring,
        open: async (options) => ({
          ...(await open(options)),
          ...{ metrics: broken, logs: broken, close: broken },
        }),
      },
    },
  });
  await telemetry.apply(settings, HEADER);
  telemetry.exportMetricMinutes([]);
  telemetry.sendLogs([]);
  telemetry.sendLogs([]);
  await waitFor(() => telemetry.status().logs.failuresLastHour === 2);
  expect(telemetry.status().metrics.failuresLastHour).toBe(1);
  await telemetry.shutdown();
  await waitFor(() => lines.some((line) => line.includes("telemetry.close")));
  expect(lines.filter((line) => line.includes("OTLP logs export failed"))).toHaveLength(1);
  expect(lines.join("\n")).not.toContain("s3cret");
});
