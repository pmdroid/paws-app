import { afterEach, expect, test } from "bun:test";
import { Server, ServerCredentials, status, type sendUnaryData } from "@grpc/grpc-js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  costExporter,
  createFakeNpmRegistry,
  createPluginPackages,
  monitoringExporter,
  movedPluginChecks,
  startInstalledPlugins,
} from "../src/plugin-packages";
import { exportAlerts } from "../src/alerts";
import { useDatabaseSecrets } from "../src/credentials";
import { insertMetricMinutesSteps, type Db } from "../src/db";
import { setJournalSink } from "../src/journal";
import {
  MOVED_PLUGINS,
  type Exporter,
  type JsonValue,
  type MonitoringOptions,
  type MonitoringSettings,
} from "../src/plugins";
import { createTelemetry } from "../src/telemetry";
import { monitoringSettings } from "./monitoring-settings";
import { installPackagedPlugin } from "./packaged-plugin";
import { tempStore } from "./pglite";

const HEADER = "Bearer s3cret-value";
const MINUTE = 60_000;
const NOW = 30_000_000 * MINUTE;
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const done of cleanup.splice(0).reverse()) await done();
});

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "opentelemetry-package-"));
  cleanup.push(() => rm(home, { recursive: true, force: true }));
  const { db, close } = await tempStore();
  cleanup.push(close);
  const secrets = await useDatabaseSecrets(db, join(home, "secrets"));
  cleanup.push(() => secrets.close());
  const start = () => startInstalledPlugins({ store: db, folder: home, off: false });
  return { db, start };
}

type Received = { path: string; auth: string; body: string };

/* Why: A local stand-in for an OpenTelemetry collector, over gRPC and over HTTP. */
async function fakeCollector() {
  const received: Received[] = [];
  const collector = { received, deny: false, grpc: "", http: "" };
  const bytes = (body: Buffer) => body;
  const server = new Server();
  for (const [area, name] of [
    ["metrics", "Metrics"],
    ["logs", "Logs"],
    ["trace", "Trace"],
  ]) {
    const path = `/opentelemetry.proto.collector.${area}.v1.${name}Service/Export`;
    server.addService(
      {
        Export: {
          ...{ path, requestStream: false, responseStream: false },
          ...{ requestSerialize: bytes, requestDeserialize: bytes },
          ...{ responseSerialize: bytes, responseDeserialize: bytes },
        },
      },
      {
        Export(
          call: { request: Buffer; metadata: { get(name: string): unknown[] } },
          done: sendUnaryData<Buffer>,
        ) {
          const auth = String(call.metadata.get("authorization")[0]);
          received.push({ path, auth, body: call.request.toString("latin1") });
          if (collector.deny) done({ code: status.UNAUTHENTICATED, details: `no ${auth}` });
          else done(null, Buffer.alloc(0));
        },
      },
    );
  }
  const port = await new Promise<number>((resolve, reject) =>
    server.bindAsync("127.0.0.1:0", ServerCredentials.createInsecure(), (error, bound) =>
      error ? reject(error) : resolve(bound),
    ),
  );
  cleanup.push(() => server.forceShutdown());
  const http = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const auth = request.headers.get("authorization") ?? "";
      const body = Buffer.from(await request.arrayBuffer()).toString("latin1");
      received.push({ path: new URL(request.url).pathname, auth, body });
      if (collector.deny) return new Response(`no ${auth}`, { status: 401 });
      return new Response(new Uint8Array(), {
        headers: { "content-type": request.headers.get("content-type")! },
      });
    },
  });
  cleanup.push(() => http.stop(true));
  collector.grpc = `http://127.0.0.1:${port}`;
  collector.http = http.url.origin;
  return collector;
}

const raiseAlert = (db: Db) =>
  db.run((q) =>
    insertMetricMinutesSteps(q, [
      {
        ...{ name: "http.request", count: 30, sum: 30, max: 1, buckets: null, gauge: null },
        minute: NOW - MINUTE,
        labels: { route: "/v1/heartbeat", method: "POST", status_class: "4xx" },
      },
    ]),
  );

function telemetryWith(exporter: Exporter | null) {
  const telemetry = createTelemetry({
    ...{ version: "v1", instanceId: "paws.test", exporter },
    countFailure: () => {},
  });
  cleanup.push(() => telemetry.shutdown());
  return telemetry;
}

test("the installed package sends every kind of data over gRPC and both HTTP forms", async () => {
  const { db, start } = await fixture();
  const collector = await fakeCollector();
  await installPackagedPlugin(db, "opentelemetry");
  const built = join(import.meta.dir, "../packages/plugin-opentelemetry/dist/plugin.js");
  expect((await Bun.file(built).text()).includes(join(import.meta.dir, ".."))).toBe(false);
  const installed = await start();
  const exporter = monitoringExporter(installed)!;
  expect(exporter.definition.name).toBe("opentelemetry");
  expect(costExporter(installed)).toBeNull();
  cleanup.push(setJournalSink(() => {}));

  const sendTest = async (settings: MonitoringSettings) => {
    const result = await exporter.runAction!("test", {
      ...{ workspaceId: "workspace", userId: "admin", repository: null },
      ...{ signal: AbortSignal.timeout(20_000), fetch: globalThis.fetch },
      values: settings as unknown as Record<string, JsonValue>,
      secrets: new Map([["header", HEADER]]),
    });
    return result.kind === "status" ? result.state : result.kind;
  };

  const protocols: MonitoringOptions["protocol"][] = ["grpc", "http/json", "http/protobuf"];
  for (const protocol of protocols) {
    collector.received.length = 0;
    const settings = monitoringSettings({
      ...{ connection: { protocol }, environment: "test" },
      endpoint: protocol === "grpc" ? collector.grpc : collector.http,
      traces: { enabled: true },
    });
    const telemetry = telemetryWith(exporter);
    expect(await sendTest(settings)).toBe("working");
    await telemetry.apply(settings, HEADER);
    const log = { at: NOW, severity: "info", event: "paws.item.transition", attributes: {} };
    telemetry.exportMetricMinutes([
      {
        ...{ minute: NOW, name: "jobs.queue_depth", labels: { queue: "merge" } },
        ...{ count: 1, sum: 7, max: 7, buckets: null, gauge: 7 },
      },
    ]);
    telemetry.sendLogs([{ ...log, severity: "info", body: "item moved" }]);
    expect(await telemetry.flush()).toBe(true);
    expect(
      await telemetry.sendAlerts([
        { ...log, severity: "critical", event: "paws.alert.raised", body: "alert raised" },
      ]),
    ).toBe(true);
    const span = { name: "paws.item", start: NOW, end: NOW + MINUTE, attributes: {} };
    expect(
      await telemetry.sendTrace({
        traceId: "a".repeat(32),
        root: span,
        spans: [{ ...span, name: "paws.run" }],
      }),
    ).toBe(true);
    const sent = collector.received.map(({ body }) => body).join("\n");
    const wanted = ["jobs.queue_depth", "item moved", "alert raised", "paws.run", "paws.test"];
    expect([protocol, wanted.filter((text) => !sent.includes(text))]).toEqual([protocol, []]);
    expect(new Set(collector.received.map(({ auth }) => auth))).toEqual(new Set([HEADER]));

    collector.deny = true;
    expect(await sendTest(settings)).toBe("rejected");
    collector.deny = false;
  }
}, 30_000);

test("without the plugin nothing is sent, and the plugins page offers the package", async () => {
  const { db, start } = await fixture();
  const collector = await fakeCollector();
  const lines: string[] = [];
  cleanup.push(setJournalSink((line) => lines.push(line)));
  const packages = createPluginPackages({
    store: db,
    registry: createFakeNpmRegistry().registry,
    moved: MOVED_PLUGINS.filter(({ id }) => id === "opentelemetry"),
    usedExporters: async () => [],
  });
  expect(movedPluginChecks(await packages.moved())).toEqual([]);
  const settings = monitoringSettings({ endpoint: collector.http });
  const without = telemetryWith(monitoringExporter(await start()));
  await without.apply(settings, HEADER);
  await raiseAlert(db);
  await exportAlerts(db, without, NOW);
  expect(await without.flush()).toBe(false);
  expect(collector.received).toEqual([]);
  expect(without.status().error).toBeNull();
  expect(lines.join("\n")).not.toMatch(/telemetry/i);

  await installPackagedPlugin(db, "opentelemetry");
  const running = telemetryWith(monitoringExporter(await start()));
  await running.apply(settings, HEADER);
  await exportAlerts(db, running, NOW + MINUTE);
  expect(collector.received).toMatchObject([
    { path: "/v1/logs", auth: HEADER, body: expect.stringContaining("paws.alert.raised") },
  ]);
});
