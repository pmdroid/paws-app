import { SCREEN_NOW, statusApi, type Screen } from "./screen";

const at = Date.parse(SCREEN_NOW) - 60_000;
const telemetry = {
  enabled: true,
  endpoint: "https://otlp.grafana.example/otlp",
  protocol: "http/protobuf",
  headerName: "Authorization",
  environment: "production",
  metrics: { enabled: true, intervalMinutes: 1, temporality: "delta", durations: "histogram" },
  alerts: { enabled: true, minSeverity: "warning", sendCleared: true },
  items: { enabled: false, scope: "all", includeRepositoryAndRunner: true },
  traces: { enabled: false, which: "all", detail: "stages_and_checks", slowHours: 4 },
  headerValue: "set",
  available: true,
  status: {
    error: null,
    metrics: { lastExportAt: at, failuresLastHour: 0 },
    logs: { lastExportAt: at, failuresLastHour: 0 },
    traces: { lastExportAt: null, failuresLastHour: 0 },
  },
};
const api = { ...statusApi(), "/api/settings/telemetry": telemetry };
const path = "/workspace/telemetry";
const ready = "#telemetry-enabled";

export default [
  { name: "workspace-telemetry", path, api, ready },
  {
    name: "workspace-telemetry-more",
    path,
    api,
    ready,
    act: async (page) => {
      await page.getByRole("button", { name: "Edit Alerts" }).click();
      await page.locator("#telemetry-traces").scrollIntoViewIfNeeded();
    },
  },
  {
    name: "workspace-telemetry-off",
    path,
    api: {
      ...api,
      "/api/settings/telemetry": {
        ...telemetry,
        enabled: false,
        endpoint: "",
        environment: "",
        headerValue: "notSet",
      },
    },
    ready,
    widths: [1440],
    act: async (page) => {
      await page.locator("#telemetry-destination").selectOption("grafana");
    },
  },
  {
    name: "workspace-telemetry-stopped",
    path,
    api: { ...api, "/api/settings/telemetry": { ...telemetry, available: false } },
    ready: '[data-telemetry="off"]',
    widths: [1440],
  },
  {
    name: "workspace-telemetry-missing",
    path,
    api: {
      ...api,
      "/api/settings/telemetry": { ...telemetry, enabled: false, available: false },
    },
    ready: "[data-telemetry-missing]",
    widths: [1440],
  },
] satisfies Screen[];
