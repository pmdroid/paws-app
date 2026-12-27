import { afterEach, expect, test } from "bun:test";
import { ExportResultCode, type ExportResult } from "@opentelemetry/core";
import { InMemoryLogRecordExporter, type ReadableLogRecord } from "@opentelemetry/sdk-logs";
import { createOpenTelemetryExporter, type ExporterSet } from "./plugin-sources";
import { exportAlerts, readAlertExportWorkspaceId, readAlerts } from "../src/alerts";
import {
  deliveredAlertEventsSteps,
  exportedAlertsSteps,
  pruneAlertEventsSteps,
  insertMetricMinutesSteps,
  listOutboxSteps,
  pendingAlertEventsSteps,
  recordCostBudgetLevelsSteps,
  saveCostBudgetSteps,
  updateSetting,
  type Db,
} from "../src/db";
import {
  createTelemetry,
  parseTelemetrySettings,
  saveTelemetrySettings,
  type Telemetry,
  type TelemetrySettings,
} from "../src/telemetry";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const MINUTE = 60_000;
const NOW = Date.UTC(2026, 10, 27, 6, 0, 0);
const HEARTBEAT = "runner_http_4xx:/v1/heartbeat";
let closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(closers.map((close) => close()));
  closers = [];
});

async function store(): Promise<Db> {
  const opened = await tempStore();
  closers.push(opened.close);
  return opened.db;
}

const on = (alerts: Partial<TelemetrySettings["alerts"]> = {}): TelemetrySettings => {
  const settings = parseTelemetrySettings({ enabled: true, endpoint: "https://otel.example.com" });
  return {
    ...settings,
    metrics: { ...settings.metrics, enabled: false },
    alerts: { ...settings.alerts, ...alerts },
  };
};

async function telemetry(settings: TelemetrySettings | null = on()) {
  const memory = new InMemoryLogRecordExporter();
  const failing = { on: false };
  const logs = Object.assign(Object.create(memory) as InMemoryLogRecordExporter, {
    export: (items: ReadableLogRecord[], done: (result: ExportResult) => void) =>
      failing.on
        ? done({ code: ExportResultCode.FAILED, error: new Error("down") })
        : memory.export(items, done),
  });
  const set = async () => ({ logs: () => logs }) as unknown as ExporterSet;
  const handle = createTelemetry({
    version: "test",
    instanceId: "paws.test",
    exporter: createOpenTelemetryExporter({ "http/protobuf": set, "http/json": set, grpc: set }),
    countFailure: () => {},
  });
  closers.push(() => handle.shutdown());
  if (settings !== null) await handle.apply(settings, null);
  const sent = (attribute = "paws.alert.key") => {
    const found = memory.getFinishedLogRecords().filter((r) => r.attributes[attribute]);
    memory.reset();
    return found.map((r) => `${r.eventName} ${String(r.attributes[attribute])} ${r.severityText}`);
  };
  return { handle, sent, failing };
}

function runnerErrors(db: Db, route: string, minute = NOW - MINUTE) {
  const row = { name: "http.request", count: 30, sum: 30, max: 1, buckets: null, gauge: null };
  const labels = { route, method: "POST", status_class: "4xx" };
  return db.run((q) => insertMetricMinutesSteps(q, [{ ...row, minute, labels }]));
}

const stored = (db: Db) => db.run((q) => exportedAlertsSteps(q));
const queued = (db: Db, destination = "otlp") =>
  db.run((q) => pendingAlertEventsSteps(q, destination, 10));

test("a retired runner backlog alert is readable and clears once", async () => {
  const db = await store();
  const { handle, sent } = await telemetry();
  const key = "runner_pinned_backlog:r";
  const row = { key, severity: "warning", title: "Old backlog", since: NOW - 1, count: 1 };
  await seed(db, (q) => q.orm.insert(q.t.exportedAlert).values(row));
  await exportAlerts(db, handle, NOW);
  expect(sent()).toEqual([expect.stringContaining(`paws.alert.cleared ${key}`)]);
  expect(await queued(db, "other")).toMatchObject([{ key, title: "Old backlog" }]);
  await exportAlerts(db, handle, NOW + MINUTE);
  expect(sent()).toEqual([]);
});

test("a new alert raises once, stays quiet while unchanged and clears once when gone", async () => {
  const db = await store();
  const { handle, sent } = await telemetry();
  await runnerErrors(db, "/v1/heartbeat");
  await exportAlerts(db, handle, NOW);
  expect(sent()).toEqual([`paws.alert.raised ${HEARTBEAT} ERROR`]);
  await exportAlerts(db, handle, NOW + MINUTE);
  expect(sent()).toEqual([]);
  await exportAlerts(db, handle, NOW + 20 * MINUTE);
  expect(sent()).toEqual([`paws.alert.cleared ${HEARTBEAT} ERROR`]);
  expect(await stored(db)).toEqual([]);
});

test("the export ignores alert kinds muted in old saved settings and reads their workspace", async () => {
  const db = await store();
  const { handle, sent } = await telemetry();
  const hold = { repository: "paws/app", checkId: "rules", line: "broken", probeAt: NOW };
  await seed(db, (q) => q.orm.insert(q.t.closeoutCheckHold).values(hold));
  expect(await readAlertExportWorkspaceId(db)).toBeUndefined();
  await updateSetting(db, "settings.alerts", () =>
    JSON.stringify({
      muted: ["closeout_check_hold", "runner_pinned_backlog"],
      workspaceId: "ws_1",
    }),
  );
  expect(await readAlertExportWorkspaceId(db)).toBe("ws_1");
  await updateSetting(db, "settings.alerts", () => JSON.stringify({ muted: "not a list" }));
  expect(await readAlertExportWorkspaceId(db)).toBeUndefined();

  await exportAlerts(db, handle, NOW);

  expect(sent()).toEqual([expect.stringContaining("closeout_check_hold:paws/app:rules")]);
  expect(await queued(db)).toEqual([]);
});

test("the budget alert, which only admins may see, isn't exported", async () => {
  const db = await store();
  const { handle, sent } = await telemetry();
  const month = "2026-11";
  const plan = { workspaceId: "workspace", monthlyMicros: 100_000_000, now: NOW };
  const workspace = { id: "workspace", name: "Acme", createdAt: NOW };
  await seed(db, (q) => q.orm.insert(q.t.workspace).values(workspace));
  await db.run((q) => saveCostBudgetSteps(q, { ...plan, updatedBy: null }));
  await db.transaction((q) =>
    recordCostBudgetLevelsSteps(q, { ...plan, month, reached: [50], detail: "" }),
  );
  await runnerErrors(db, "/v1/heartbeat");
  const open = await readAlerts(db, NOW, undefined, undefined, "workspace");
  expect(open.map((alert) => alert.id)).toContain("cost_budget:2026-11:50");
  await exportAlerts(db, handle, NOW, { workspaceId: "workspace" });
  expect(sent()).toEqual([`paws.alert.raised ${HEARTBEAT} ERROR`]);
  expect((await stored(db)).map((row) => row.key)).toEqual([HEARTBEAT]);
});

test("a restart with stored state emits nothing new", async () => {
  const db = await store();
  await runnerErrors(db, "/v1/heartbeat");
  const before = await telemetry();
  await exportAlerts(db, before.handle, NOW);
  expect(before.sent()).toHaveLength(1);
  const after = await telemetry();
  await exportAlerts(db, after.handle, NOW + MINUTE);
  expect(after.sent()).toEqual([]);
});

test("alerts raise and clear with their details while telemetry is off", async () => {
  const db = await store();
  await runnerErrors(db, "/v1/heartbeat");
  const { handle, sent } = await telemetry(null);
  await exportAlerts(db, handle, NOW);
  const detail = "/v1/heartbeat answered 30 4xx responses in the last 10 minutes.";
  expect(await stored(db)).toMatchObject([{ key: HEARTBEAT, detail }]);
  expect(await queued(db)).toMatchObject([{ event: "paws.alert.raised", detail }]);
  await exportAlerts(db, handle, NOW + 20 * MINUTE);
  expect(await queued(db)).toMatchObject([
    { event: "paws.alert.raised", detail },
    { event: "paws.alert.cleared", detail },
  ]);
  expect(await stored(db)).toEqual([]);
  expect(sent()).toEqual([]);
});

test("OTLP acknowledges warnings below its severity floor and suppressed clears", async () => {
  const db = await store();
  await runnerErrors(db, "/v1/heartbeat");
  await seed(db, (q) =>
    q.orm.insert(q.t.outbox).values({
      ...{ target: "linear", op: "plan", idempotencyKey: "plan", payload: {}, status: "dead" },
      createdAt: NOW - 5 * MINUTE,
    }),
  );
  const { handle, sent } = await telemetry(on({ minSeverity: "critical", sendCleared: false }));
  await exportAlerts(db, handle, NOW);
  expect(sent()).toEqual([`paws.alert.raised ${HEARTBEAT} ERROR`]);
  expect(await queued(db)).toEqual([]);
  expect((await queued(db, "other")).map((event) => event.severity)).toEqual([
    "critical",
    "warning",
  ]);
  await exportAlerts(db, handle, NOW + 20 * MINUTE);
  expect(sent()).toEqual([]);
  expect(await queued(db)).toEqual([]);
});

test("a run emits at most 200 records and the next run sends the rest", async () => {
  const db = await store();
  for (let route = 0; route < 201; route++) await runnerErrors(db, `/v1/r${route}`);
  const { handle, sent } = await telemetry();
  await exportAlerts(db, handle, NOW);
  expect(sent()).toHaveLength(200);
  await exportAlerts(db, handle, NOW);
  expect(sent()).toHaveLength(1);
});

test("every start and end seen while delivery fails is kept and sent in order", async () => {
  const db = await store();
  await runnerErrors(db, "/v1/heartbeat");
  const { handle, sent, failing } = await telemetry();
  failing.on = true;
  await exportAlerts(db, handle, NOW);
  await exportAlerts(db, handle, NOW + 20 * MINUTE);
  await runnerErrors(db, "/v1/heartbeat", NOW + 20 * MINUTE);
  failing.on = false;
  await exportAlerts(db, handle, NOW + 21 * MINUTE);
  expect(sent().map((line) => line.split(" ")[0])).toEqual([
    "paws.alert.raised",
    "paws.alert.cleared",
    "paws.alert.raised",
  ]);
  await exportAlerts(db, handle, NOW + 22 * MINUTE);
  expect(sent()).toEqual([]);
});

test("accepted trade-off: a crash after sendAlerts() and before delivery is recorded resends each record once with the same paws.alert.event_id", async () => {
  const db = await store();
  await runnerErrors(db, "/v1/heartbeat");
  const { handle, sent } = await telemetry();
  let crash = false;
  const crashing: Db = {
    ...db,
    run: (body) => (crash ? Promise.reject(new Error("crash")) : db.run(body)),
  };
  const sending: Telemetry = {
    ...handle,
    sendAlerts: async (records) => (crash = await handle.sendAlerts(records)),
  };
  await expect(exportAlerts(crashing, sending, NOW)).rejects.toThrow("crash");
  const first = sent("paws.alert.event_id");
  expect(first).toEqual([`paws.alert.raised paws.alert.raised:${HEARTBEAT}:${NOW - MINUTE} ERROR`]);
  await exportAlerts(db, handle, NOW + MINUTE);
  expect(sent("paws.alert.event_id")).toEqual(first);
  await exportAlerts(db, handle, NOW + 2 * MINUTE);
  expect(sent()).toEqual([]);
});

test("a full item-log queue neither drops nor falsely confirms alert records", async () => {
  const db = await store();
  await runnerErrors(db, "/v1/heartbeat");
  const { handle, sent, failing } = await telemetry();
  for (let i = 0; i < 3000; i++)
    handle.sendLogs([{ body: "paws.item.transition", attributes: {} }]);
  failing.on = true;
  await exportAlerts(db, handle, NOW);
  failing.on = false;
  await handle.flush("logs");
  expect(await queued(db)).toHaveLength(1);
  await exportAlerts(db, handle, NOW + MINUTE);
  expect(sent()).toEqual([`paws.alert.raised ${HEARTBEAT} ERROR`]);
  expect(await queued(db)).toEqual([]);
});

test("destinations acknowledge independently and pruning waits for every destination", async () => {
  const db = await store();
  const { handle } = await telemetry();
  await runnerErrors(db, "/v1/heartbeat");
  await exportAlerts(db, handle, NOW);
  const [event] = await queued(db, "other");
  expect(event?.key).toBe(HEARTBEAT);
  expect(await queued(db)).toEqual([]);
  const prune = (before: number) =>
    db.run((q) => pruneAlertEventsSteps(q, ["otlp", "other"], before));
  await prune(NOW + 1);
  expect(await queued(db, "other")).toEqual([event!]);
  await db.run((q) => deliveredAlertEventsSteps(q, "other", [event!.id]));
  expect(await queued(db, "other")).toEqual([]);
  const week = 7 * 24 * 60 * MINUTE;
  await exportAlerts(db, handle, NOW + week - 1);
  expect(await queued(db, "new")).toContainEqual(event!);
  await exportAlerts(db, handle, NOW + week + 1);
  expect(await queued(db, "new")).toMatchObject([{ event: "paws.alert.cleared" }]);
});

test("toggling telemetry preserves open alerts and their delivery history", async () => {
  const db = await store();
  await runnerErrors(db, "/v1/heartbeat");
  const { handle, sent } = await telemetry();
  await saveTelemetrySettings(db, on(), NOW);
  await exportAlerts(db, handle, NOW);
  expect(sent()).toHaveLength(1);
  await saveTelemetrySettings(db, { ...on(), enabled: false }, NOW);
  await saveTelemetrySettings(db, on(), NOW);
  await exportAlerts(db, handle, NOW + MINUTE);
  expect(sent()).toEqual([]);
  expect(await queued(db, "other")).toHaveLength(1);
});

test("alert evaluation never enqueues messages to the retired Slack transport", async () => {
  const db = await store();
  const { handle } = await telemetry(null);
  await runnerErrors(db, "/v1/heartbeat");
  await exportAlerts(db, handle, NOW);
  expect(await db.run((q) => exportedAlertsSteps(q))).toMatchObject([{ key: HEARTBEAT }]);
  expect(await db.run((q) => listOutboxSteps(q))).toEqual([]);
});
