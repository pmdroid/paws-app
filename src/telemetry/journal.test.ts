import { afterEach, expect, test } from "bun:test";
import { InMemoryLogRecordExporter } from "@opentelemetry/sdk-logs";
import { MONITORING_DEFAULTS, monitoringSettings } from "../../test/monitoring-settings";
import {
  createOpenTelemetryExporter,
  type ExporterLoaders,
  type ExporterSet,
} from "../../test/plugin-sources";
import { tempStore } from "../../test/pglite";
import { journal, journalCaught, setJournalSink } from "../journal";
import { createFakeExporter, type MonitoringSettings } from "../plugins";
import { createTelemetry } from ".";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const done of cleanup.splice(0).reverse()) await done();
});

async function setup(lines: Partial<MonitoringSettings["journal"]>) {
  const printed: string[] = [];
  cleanup.push(setJournalSink((line) => void printed.push(line)));
  const exporter = createFakeExporter();
  const telemetry = createTelemetry({
    ...{ version: "v1", instanceId: "paws.test", exporter, countFailure() {} },
  });
  cleanup.push(() => telemetry.shutdown());
  await telemetry.apply(monitoringSettings({ items: { enabled: false }, journal: lines }), null);
  return { printed, exporter, telemetry, logs: exporter.received.logs };
}

const ALL = [
  "catch item=PAS-1 operation=loop.read error=timed out",
  "slow db call site=a",
  "web ready",
  "catch item=none operation=files.read expected=optional file may be absent code=ENOENT error=gone",
];
function writeAll() {
  journalCaught(new Error("timed out"), "loop.read", "PAS-1");
  journal("slow db call site=a", "warning");
  journal("web ready");
  const gone = Object.assign(new Error("gone"), { code: "ENOENT" });
  journalCaught(gone, "files.read", null, "optional file may be absent");
}

test("only lines at or above the lowest level are sent, and every line is still printed", async () => {
  for (const [lines, severities] of [
    [{ enabled: true }, ["error", "warning"]],
    [{ enabled: true, minLevel: "error" }, ["error"]],
    [{ enabled: true, minLevel: "debug" }, ["error", "warning", "info", "debug"]],
    [{ enabled: false, minLevel: "debug" }, []],
  ] as const) {
    const { printed, logs } = await setup(lines);
    writeAll();
    expect(printed).toEqual(ALL);
    expect(logs.map(({ severity }) => severity)).toEqual([...severities]);
    expect(logs.map(({ body }) => body)).toEqual(ALL.slice(0, severities.length));
    for (const done of cleanup.splice(0).reverse()) await done();
  }
});

test("a record names its event, item and operation only when the line has them", async () => {
  const { logs } = await setup({ enabled: true, minLevel: "debug" });
  writeAll();
  journalCaught(new Error("x"), "orchestrator.holdForGitHubWorkspaceFault", "PAS-2");
  expect(logs.every(({ event, at }) => event === "paws.journal" && at !== undefined)).toBe(true);
  expect(logs.map(({ attributes }) => attributes)).toEqual([
    { "paws.item_id": "PAS-1", "paws.operation": "loop.read" },
    {},
    {},
    { "paws.operation": "files.read" },
    { "paws.item_id": "PAS-2", "paws.operation": "orchestrator.holdForGitHubWorkspaceFault" },
  ]);
});

test("a token is redacted in what is sent", async () => {
  const { logs } = await setup({ enabled: true });
  const token = `sk-${"a1B2".repeat(8)}`;
  journal(`refused operation=${token} key ${token}`, "warning");
  expect(logs).toHaveLength(1);
  expect(logs[0]!.body).toContain("key [redacted]");
  expect(JSON.stringify(logs)).not.toContain(token);
});

test("the exporter's own lines are printed but never sent", async () => {
  const { printed, exporter, telemetry, logs } = await setup({ enabled: true, minLevel: "debug" });
  exporter.answer = { ok: false, error: "refused", status: 500 };
  await telemetry.sendAlerts([{ body: "a", attributes: {} }]);
  journalCaught(new Error("x"), "telemetry.flush", null);
  journalCaught(new Error("x"), "telemetry.close", null);
  expect(printed.map((line) => line.split(" error=")[0])).toEqual([
    "OTLP logs export failed: refused",
    "catch item=none operation=telemetry.flush",
    "catch item=none operation=telemetry.close",
  ]);
  expect(logs).toEqual([]);
});

test("turning the section off or stopping sends no more lines", async () => {
  const { printed, telemetry, logs } = await setup({ enabled: true });
  await telemetry.apply(monitoringSettings(), null);
  journal("off", "error");
  await telemetry.apply(monitoringSettings({ journal: { enabled: true } }), null);
  journal("on", "error");
  await telemetry.shutdown();
  journal("stopped", "error");
  expect(printed).toEqual(["off", "on", "stopped"]);
  expect(logs.map(({ body }) => body)).toEqual(["on"]);
});

test("saved settings without the Journal section load with the defaults", async () => {
  expect(MONITORING_DEFAULTS.journal).toEqual({ enabled: false, minLevel: "warning" });
  const { db, close } = await tempStore();
  cleanup.push(close);
  const { telemetry } = await setup({ enabled: true });
  const { journal: _, ...values } = monitoringSettings();
  await telemetry.refresh(db, async () => ({ values, secrets: new Map() }));
  expect(telemetry.settings()).toEqual(monitoringSettings());
});

test("the plugin sends each level with its OpenTelemetry severity", async () => {
  cleanup.push(setJournalSink(() => undefined));
  const memory = new InMemoryLogRecordExporter();
  const set = { logs: () => memory } as unknown as ExporterSet;
  const telemetry = createTelemetry({
    ...{ version: "v1", instanceId: "paws.test", countFailure() {} },
    exporter: createOpenTelemetryExporter({
      "http/protobuf": async () => set,
    } as unknown as ExporterLoaders),
  });
  cleanup.push(() => telemetry.shutdown());
  await telemetry.apply(
    monitoringSettings({
      ...{ metrics: { enabled: false }, items: { enabled: false } },
      journal: { enabled: true, minLevel: "debug" },
    }),
    null,
  );
  writeAll();
  await telemetry.flush();
  expect(
    memory.getFinishedLogRecords().map((r) => [r.eventName, r.severityNumber, r.severityText]),
  ).toEqual([
    ["paws.journal", 17, "ERROR"],
    ["paws.journal", 13, "WARN"],
    ["paws.journal", 9, "INFO"],
    ["paws.journal", 5, "DEBUG"],
  ]);
});
