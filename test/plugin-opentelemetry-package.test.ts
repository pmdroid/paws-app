import { afterEach, expect, test } from "bun:test";
import { Server, ServerCredentials, status, type sendUnaryData } from "@grpc/grpc-js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeNpmRegistry } from "../src/agent-catalog";
import { exportAlerts } from "../src/alerts";
import { useDatabaseSecrets } from "../src/credentials";
import { insertMetricMinutesSteps, type Db } from "../src/db";
import { setJournalSink } from "../src/journal";
import {
  costExporter,
  createPluginPackages,
  monitoringExporter,
  movedPluginChecks,
  startInstalledPlugins,
} from "../src/plugin-packages";
import { createFakeExporter, MOVED_PLUGINS, parquetExporter, type Exporter } from "../src/plugins";
import { handleTelemetrySettingsRequest } from "../src/settings";
import {
  createTelemetry,
  parseTelemetrySettings,
  readTelemetrySettings,
  telemetryHeader,
  type TelemetryProtocol,
} from "../src/telemetry";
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
  const start = () =>
    startInstalledPlugins({ store: db, folder: home, off: false, integrations: {} });
  return { db, home, start };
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
  const exporter = monitoringExporter(installed, createFakeExporter())!;
  expect(exporter.definition.name).toBe("opentelemetry");
  expect(costExporter(installed)).toBe(parquetExporter);
  cleanup.push(setJournalSink(() => {}));

  const protocols: TelemetryProtocol[] = ["grpc", "http/json", "http/protobuf"];
  for (const protocol of protocols) {
    collector.received.length = 0;
    const settings = parseTelemetrySettings({
      ...{ enabled: true, protocol, environment: "test" },
      endpoint: protocol === "grpc" ? collector.grpc : collector.http,
      traces: { enabled: true },
      items: { enabled: true },
    });
    const telemetry = telemetryWith(exporter);
    expect(await telemetry.check(settings, HEADER)).toEqual({ ok: true });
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
    const denied = await telemetry.check(settings, HEADER);
    expect(denied).toMatchObject({ ok: false, status: protocol === "grpc" ? 16 : 401 });
    expect(JSON.stringify(denied)).not.toContain("s3cret");
    collector.deny = false;
  }
}, 30_000);

test("without the plugin nothing is sent, the settings, header and alerts stay, and Paws names the package", async () => {
  const { db, home, start } = await fixture();
  const collector = await fakeCollector();
  const lines: string[] = [];
  cleanup.push(setJournalSink((line) => lines.push(line)));
  const call = async (exporter: Exporter | null, method = "GET", path = "", body?: object) => {
    const telemetry = telemetryWith(exporter);
    await telemetry.apply(await readTelemetrySettings(db), telemetryHeader.read(home));
    const response = (await handleTelemetrySettingsRequest(
      new Request(`http://127.0.0.1:8787/api/settings/telemetry${path}`, {
        method,
        headers: { "x-paws-csrf": "csrf", "content-type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      { home, store: db, telemetry, csrfToken: "csrf", role: "admin", audit: async () => {} },
    ))!;
    return { status: response.status, body: await response.json() };
  };
  await call(createFakeExporter(), "PUT", "", {
    ...{ enabled: true, endpoint: collector.http, headerValue: HEADER },
  });
  const packages = createPluginPackages({
    store: db,
    registry: createFakeNpmRegistry().registry,
    moved: MOVED_PLUGINS.filter(({ id }) => id === "opentelemetry"),
    bundled: [],
    usedExporters: async () => ((await readTelemetrySettings(db)).enabled ? ["opentelemetry"] : []),
  });
  const checks = async () => movedPluginChecks((await packages.moved()).inUse);
  expect(await checks()).toMatchObject([
    {
      ok: false,
      detail: expect.stringMatching(/The export has stopped\..*paws-plugin-opentelemetry/),
    },
  ]);

  const gone = monitoringExporter(await start(), null);
  expect(gone).toBeNull();
  const error = "The OpenTelemetry plugin isn't running.";
  expect((await call(gone)).body).toMatchObject({
    ...{ enabled: true, available: false, headerValue: "set", status: { error } },
  });
  expect(lines.join("\n")).toContain("Install @pmdroid/paws-plugin-opentelemetry");
  expect(await call(gone, "PUT", "", { environment: "test" })).toEqual({
    status: 409,
    body: { error },
  });
  expect((await call(gone, "POST", "/check", {})).body).toEqual({
    ok: false,
    status: null,
    error,
  });
  const stopped = telemetryWith(gone);
  await stopped.apply(await readTelemetrySettings(db), telemetryHeader.read(home));
  await raiseAlert(db);
  await exportAlerts(db, stopped, NOW);

  await installPackagedPlugin(db, "opentelemetry");
  expect(await checks()).toEqual([]);
  const back = telemetryWith(monitoringExporter(await start(), null));
  await back.apply(await readTelemetrySettings(db), telemetryHeader.read(home));
  await exportAlerts(db, back, NOW + MINUTE);
  expect(collector.received).toMatchObject([
    { path: "/v1/logs", auth: HEADER, body: expect.stringContaining("paws.alert.raised") },
  ]);

  expect((await call(gone, "PUT", "", { enabled: false })).body).toMatchObject({
    ...{ enabled: false, available: false, headerValue: "set" },
    endpoint: collector.http,
  });
  expect(telemetryHeader.read(home)).toBe(HEADER);
});
