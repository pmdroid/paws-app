import { afterEach, expect, test } from "bun:test";
import { codeHostGuide, createFakeCodeHost } from "../../../plugins";
import type { SetupResponse } from "../contract";
import { esc } from "./format";
import { type HealthAlert, renderHealthAlerts } from "./health-alerts";
import { renderMergeSettings } from "./merge-settings";
import { renderPerformance } from "./performance";
import { setRunningCodeHost } from "./running-code-host";
import { renderSetupChecklist } from "./setup-checklist";

const { plugin: host } = createFakeCodeHost();
const EXAMPLE = codeHostGuide(host);
const PAGE = 'href="/workspace/plugins/code-host/fake-host"';
const PLUGINS = 'href="/workspace/plugins"';

afterEach(() => setRunningCodeHost(undefined, false));

const merging = (upToDateRule: string[] = []) =>
  renderMergeSettings({
    data: {
      default: { order: "queue", mainMoved: "overlap" },
      parallel: 3,
      riskGate: { on: true },
      autoApproveHighRisk: false,
      ciFixAttempts: 3,
      sessionDone: "settled",
      sessionQuietMinutes: 10,
      overlapHold: true,
      conflictProneAfter: 2,
      conflictProneDays: 7,
      hotFiles: [],
      upToDateRule,
    },
    busy: null,
    error: null,
    saved: false,
  });

const HOUR = 3_600_000;
const to = Date.parse("2026-10-09T22:00:00.000Z");
const series = (name: string, labels: Record<string, string>, gauge: number) => ({
  ...{ name, labels },
  points: [
    { at: to - HOUR, count: 4, sum: 400, max: 200, gauge, p50: 90, p95: 180, p99: 190 },
    { at: to, count: 6, sum: 600, max: 200, gauge, p50: 90, p95: 180, p99: 190 },
  ].map((point) => ({ ...point, atMostMs: null })),
});
const core = { connection: "7", resource: "core" };
const calls = [
  series("code_host.call", { ...core, caller: "checks", status_class: "2xx" }, 0),
  series("code_host.rate_remaining", core, 4_100),
  series("code_host.rate_limit", core, 5_000),
];
const health = (metrics: ReturnType<typeof series>[]) =>
  renderPerformance({
    range: "24h",
    data: { from: to - 24 * HOUR, to, series: metrics, items: [], checks: [] },
    loading: false,
    error: null,
  });

const setup: SetupResponse = {
  role: "admin",
  linear: true,
  workspace: "Acme",
  github: false,
  issueVms: false,
  issueVmAllowance: true,
  agent: false,
  delegated: false,
};

test("Merging, Health's calls and the checklist name the connected code host", () => {
  setRunningCodeHost(EXAMPLE, false);

  expect(merging()).toContain("with a merge queue on Example Host");
  expect(merging()).toContain(
    esc("Needs Example Host's “Require branches to be up to date” rule off"),
  );
  expect(merging(["acme/web"])).toContain(
    "Example Host requires branches to be up to date in acme/web",
  );

  for (const text of [
    "Example Host rate limit",
    "Example Host calls",
    "Example Host requests by caller",
    "Example Host requests left",
    "4,100",
  ])
    expect(health(calls)).toContain(text);
  expect(health([])).toContain("Shown once Paws has called Example Host in this range.");

  for (const linear of [true, false]) {
    const steps = renderSetupChecklist({ ...setup, linear });
    expect(steps).toContain(
      linear ? "Connect Example Host" : "Connect Example Host and choose repositories",
    );
    expect(steps).toContain("Connect Example Host</a>");
    expect(steps).toContain(PAGE);
  }
  expect(merging() + health(calls) + health([]) + renderSetupChecklist(setup)).not.toContain(
    "GitHub",
  );
});

test("without a code host Merging and Health say so, lead to Plugins and never say GitHub", () => {
  for (const html of [merging(), merging(["acme/web"]), health([]), health(calls)]) {
    expect(html).toContain("No code host is connected");
    expect(html).toContain(PLUGINS);
    expect(html).not.toContain("GitHub");
  }
  const missing = renderSetupChecklist({
    ...setup,
    plugins: { codeHost: "missing", agent: "ready", place: "ready" },
  });
  expect(missing).toContain("Install a code host plugin");
  expect(missing).toContain(PLUGINS);
  expect(missing).not.toContain("GitHub");
});

test("an alert leads to the page of the plugin that wrote it", () => {
  const alert: HealthAlert = {
    id: "code_host_connection_missing:7",
    severity: "critical",
    since: to,
    ...host.texts.connectionMissing("7"),
  };
  const now = new Date(to).toISOString();
  const html = renderHealthAlerts([{ ...alert, plugin: "code-host:fake-host" }], now);
  expect(html).toContain("Example Host");
  expect(html).toContain(PAGE);
  expect(renderHealthAlerts([alert], now)).not.toContain("<a ");
});
