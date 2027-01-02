import { expect, test } from "bun:test";
import { join } from "node:path";
import { journal } from "../src/journal";
import { pluginSettings } from "../src/loop";
import { pluginButtonsOf, readInstallationPlugin } from "../src/settings";
import { createTelemetry, itemTransitionLogs, telemetryFacts } from "../src/telemetry";
import { startDashboardFixture } from "./dashboard-fixture";
import { createOpenTelemetryExporter } from "./plugin-sources";

const id = "exporter:opentelemetry";
const HEADER = "Bearer s3cret-value";
const NOW = 30_000_000 * 60_000;
const OFF = { metrics: false, alerts: false, items: false, journal: false, traces: false };
type Preset = {
  id: string;
  values: {
    endpoint: string;
    connection: Record<"protocol" | "headerName" | "temporality", string>;
  };
};
type Entry = {
  revision: number;
  defaults: Record<string, unknown>;
  workspace: Record<string, unknown>;
  bindings: { id: string; version: number }[];
  actions: { id: string; kind: string }[];
  presets: Preset[];
  status: { facts: { name: string; text: string }[] } | null;
};

/* Why: The plugin's page as the server answers it, with a stand-in for an OpenTelemetry collector. */
async function fixture() {
  const received: { path: string; auth: string | null; body: string }[] = [];
  const collector = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const body = Buffer.from(await request.arrayBuffer()).toString("latin1");
      const auth = request.headers.get("authorization");
      received.push({ path: new URL(request.url).pathname, auth, body });
      if (auth === "wrong") return new Response(`no ${auth}`, { status: 401 });
      return new Response(new Uint8Array(), {
        headers: { "content-type": request.headers.get("content-type")! },
      });
    },
  });
  const exporter = createOpenTelemetryExporter();
  const telemetry = createTelemetry({ version: "v1", instanceId: "paws.test", exporter });
  const installations = [{ definition: exporter.definition }];
  const site = await startDashboardFixture({
    agentSettings: true,
    plugins: (db, home) => ({
      installations,
      forWorkspace: (workspace) => pluginSettings(db, async () => workspace, { installations }),
      actions: pluginButtonsOf([
        { ...exporter, settingsStatus: async () => ({ facts: telemetryFacts(telemetry) }) },
      ]),
      saved: () =>
        telemetry.refresh(db, () =>
          readInstallationPlugin(db, join(home, "secrets"), exporter.definition),
        ),
    }),
  });
  const answers: string[] = [];
  async function call(method: string, path = "", body?: unknown, member = false) {
    const response = await fetch(`${site.origin}/api/settings/plugins${path}`, {
      method,
      headers: {
        cookie: member ? site.cookie : site.adminCookie,
        origin: site.origin,
        "x-paws-csrf": member ? site.csrfToken : site.adminCsrfToken,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    answers.push(text);
    return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
  }
  const entry = async () => {
    const entries = (await call("GET")).body.entries as (Entry & { id: string })[];
    const found = entries.find((one) => one.id === id)!;
    return { ...found, values: { ...found.defaults, ...found.workspace } };
  };
  return {
    ...{ answers, call, collector, entry, received, telemetry },
    save: async (values: object) =>
      call("PUT", "", { id, expectedRevision: (await entry()).revision, values }),
    saveHeader: async (secret: string) =>
      call("POST", "", {
        ...{ id, slot: "header", secret },
        version: (await entry()).bindings[0]!.version,
      }),
    press: (more: object, member = false) =>
      call("POST", "/actions", { pluginId: id, action: "test", ...more }, member),
    async [Symbol.asyncDispose]() {
      await telemetry.shutdown();
      await site.close();
      await collector.stop(true);
    },
  };
}
type Site = Awaited<ReturnType<typeof fixture>>;

/* Why: One of everything that Paws can send, and what of it the collector got. */
async function sendAll({ received, telemetry }: Site) {
  received.length = 0;
  const log = { at: NOW, severity: "critical", attributes: {} } as const;
  const span = { name: "paws.item", start: NOW, end: NOW + 60_000, attributes: {} };
  telemetry.exportMetricMinutes([
    {
      ...{ minute: NOW, name: "jobs.queue_depth", labels: { queue: "merge" } },
      ...{ count: 1, sum: 7, max: 7, buckets: null, gauge: 7 },
    },
  ]);
  itemTransitionLogs(telemetry)({
    ...{ issue: "PAS-1", itemId: "PAS-1", from: "queued", event: "dispatched", to: "running" },
    ...{ version: 1, repository: null, runnerId: null },
  });
  journal("slow db call", "warning");
  await telemetry.sendAlerts([{ ...log, event: "paws.alert.raised", body: "alert raised" }]);
  await telemetry.sendTrace({
    traceId: "a".repeat(32),
    root: span,
    spans: [{ ...span, name: "paws.run" }],
  });
  await telemetry.flush();
  const got = received.map(({ body }) => body).join("\n");
  return {
    metrics: got.includes("jobs.queue_depth"),
    alerts: got.includes("alert raised"),
    items: got.includes("paws.item.transition"),
    journal: got.includes("slow db call"),
    traces: got.includes("paws.run"),
  };
}

test("saved settings take effect at once, and each kind of data goes out only when it is on", async () => {
  await using site = await fixture();
  const { values: defaults, bindings, status } = await site.entry();
  expect(defaults).toEqual({
    enabled: false,
    endpoint: "",
    environment: "",
    metrics: { enabled: true, intervalMinutes: 1, durations: "histogram" },
    alerts: { enabled: true, minSeverity: "warning", sendCleared: true },
    items: { enabled: true, scope: "all", includeRepositoryAndRunner: true },
    journal: { enabled: false, minLevel: "warning" },
    traces: { enabled: false, which: "all", detail: "stages_and_checks", slowHours: 4 },
    connection: { protocol: "http/protobuf", headerName: "Authorization", temporality: "delta" },
  });
  expect(bindings).toMatchObject([{ id: "header", version: 0 }]);
  expect(status).toEqual({ facts: [] });
  const endpoint = `${site.collector.url.origin}/`;
  const values = { ...defaults, endpoint, environment: "test" };
  const only = (kind: keyof typeof OFF | null) =>
    Object.fromEntries(
      Object.keys(OFF).map((name) => [
        name,
        { ...(defaults[name] as object), enabled: kind === name },
      ]),
    );

  expect((await site.save({ ...values, ...only("metrics") })).status).toBe(200);
  expect(await sendAll(site)).toEqual(OFF);
  for (const kind of ["metrics", "alerts", "items", "journal", "traces"] as const) {
    expect((await site.save({ ...values, enabled: true, ...only(kind) })).status).toBe(200);
    expect(await sendAll(site)).toEqual({ ...OFF, [kind]: true });
    expect(site.received.map(({ auth }) => auth)).toEqual([null]);
  }
  expect((await site.saveHeader(HEADER)).status).toBe(200);
  expect(await sendAll(site)).toEqual({ ...OFF, traces: true });
  expect(site.received).toMatchObject([{ path: "/v1/traces", auth: HEADER }]);
  expect((await site.entry()).status!.facts).toMatchObject([
    { name: "Traces", text: expect.stringMatching(/^Last sent at /) },
  ]);
  expect(site.answers.join("\n")).not.toContain("s3cret");
});

test("Send test uses the form's values and header before they are saved", async () => {
  await using site = await fixture();
  const endpoint = site.collector.url.origin;
  const values = { ...(await site.entry()).values, endpoint };
  expect((await site.entry()).actions).toMatchObject([{ id: "test", kind: "check" }]);
  const pressed = await site.press({ values, secrets: { header: HEADER } });
  expect(pressed.body.result).toMatchObject({
    state: "working",
    facts: [{ name: "Test", text: "The test metric arrived. Nothing was saved." }],
  });
  expect(site.received).toMatchObject([
    { path: "/v1/metrics", auth: HEADER, body: expect.stringContaining("paws.telemetry.check") },
  ]);
  const after = await site.entry();
  expect(after.values.endpoint).toBe("");
  expect(after.bindings).toMatchObject([{ id: "header", version: 0 }]);
  expect(site.telemetry.settings().endpoint).toBe("");

  await site.saveHeader(HEADER);
  await site.press({ values });
  expect(site.received.at(-1)!.auth).toBe(HEADER);
  const refused = await site.press({ values, secrets: { header: "wrong" } });
  expect(refused.body.result).toMatchObject({ state: "rejected" });
  expect(JSON.stringify(refused.body)).not.toContain("wrong");
  expect(site.answers.join("\n")).not.toContain("s3cret");
});

test("a saved header never goes to another server", async () => {
  await using site = await fixture();
  const endpoint = site.collector.url.origin;
  const values = { ...(await site.entry()).values, enabled: true, endpoint };
  await site.save(values);
  await site.saveHeader(HEADER);
  const other = { ...values, endpoint: "https://other.example.com" };
  const refused = {
    status: 409,
    body: { error: "Remove the saved “Header value” before you change to another server." },
  };
  expect(await site.save(other)).toEqual(refused);
  expect(await site.save({ ...values, endpoint: "" })).toEqual(refused);
  expect(await site.press({ values: other })).toEqual(refused);
  expect((await site.entry()).values.endpoint).toBe(endpoint);

  expect((await site.save({ ...values, endpoint: `${endpoint}/otlp` })).status).toBe(200);
  const typed = {
    ...values,
    endpoint: site.collector.url.origin.replace("127.0.0.1", "localhost"),
  };
  expect((await site.press({ values: typed, secrets: { header: "typed" } })).status).toBe(200);
  const { version } = (await site.entry()).bindings[0]!;
  expect((await site.call("DELETE", "", { id, slot: "header", version })).status).toBe(200);
  expect((await site.save({ ...other, enabled: false })).status).toBe(200);
});

test("a member can't change or test the settings, and values that can't work are refused", async () => {
  await using site = await fixture();
  const { values } = await site.entry();
  const body = { id, expectedRevision: 0, values };
  expect((await site.call("PUT", "", body, true)).status).toBe(403);
  expect((await site.press({ values }, true)).status).toBe(403);
  const connection = values.connection as object;
  for (const wrong of [
    { endpoint: "http://otel.example.com" },
    { endpoint: "http://localhost.example.com" },
    { endpoint: "https://user:pass@otel.example.com" },
    { endpoint: "ftp://localhost" },
    { connection: { ...connection, protocol: "udp" } },
    { connection: { ...connection, temporality: "both" } },
    { connection: { ...connection, headerName: "bad name" } },
    { metrics: { ...(values.metrics as object), intervalMinutes: 2 } },
    { alerts: { ...(values.alerts as object), minSeverity: "loud" } },
    { traces: { ...(values.traces as object), which: "some" } },
  ])
    expect([wrong, (await site.save({ ...values, ...wrong })).status]).toEqual([wrong, 400]);
  expect((await site.save({ ...values, endpoint: "http://localhost:4318/" })).status).toBe(200);
});

test("each preset fills the address of its region, the header name and the temporality", async () => {
  await using site = await fixture();
  const { presets, values } = await site.entry();
  expect(
    presets.map(({ id: name, values: { endpoint, connection } }) => [
      ...[name, endpoint, connection.headerName, connection.temporality, connection.protocol],
    ]),
  ).toEqual(
    [
      ["grafana", "", "Authorization", "cumulative"],
      ["datadog-us1", "https://otlp.datadoghq.com", "dd-api-key", "delta"],
      ["datadog-us3", "https://otlp.us3.datadoghq.com", "dd-api-key", "delta"],
      ["datadog-us5", "https://otlp.us5.datadoghq.com", "dd-api-key", "delta"],
      ["datadog-eu1", "https://otlp.datadoghq.eu", "dd-api-key", "delta"],
      ["datadog-ap1", "https://otlp.ap1.datadoghq.com", "dd-api-key", "delta"],
      ["datadog-ap2", "https://otlp.ap2.datadoghq.com", "dd-api-key", "delta"],
      ["datadog-uk1", "https://otlp.uk1.datadoghq.com", "dd-api-key", "delta"],
      ["honeycomb-us", "https://api.honeycomb.io", "x-honeycomb-team", "cumulative"],
      ["honeycomb-eu", "https://api.eu1.honeycomb.io", "x-honeycomb-team", "cumulative"],
      ["newrelic-us", "https://otlp.nr-data.net:4318", "api-key", "delta"],
      ["newrelic-eu", "https://otlp.eu01.nr-data.net:4318", "api-key", "delta"],
    ].map((row) => [...row, "http/protobuf"]),
  );
  for (const preset of presets)
    expect((await site.save({ ...values, ...preset.values })).status).toBe(200);
});
