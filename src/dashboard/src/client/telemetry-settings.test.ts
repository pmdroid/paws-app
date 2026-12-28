import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { waitFor } from "../../../../test/wait-for";
import {
  openableSettingsPages,
  searchSettings,
  setPluginPageHidden,
  setSettingsAdmin,
  workspacePages,
} from "./settings-pages";
import { checkTelemetryPage, createTelemetrySettings } from "./telemetry-settings";

const ENGINE = "http://127.0.0.1:8787";
const GLOBALS = ["window", "document", "Element", "HTMLElement", "Event"] as const;
const host = globalThis as Record<string, unknown>;
const saved = new Map<string, unknown>();
const realFetch = globalThis.fetch;
let window: Window;
let view: { available: boolean; enabled: boolean };
let requests: { method: string; body: unknown }[];

const signal = { enabled: false };
const stored = () => ({
  ...view,
  endpoint: "https://collector.example.test",
  protocol: "http/protobuf",
  headerName: "Authorization",
  environment: "production",
  metrics: { ...signal, intervalMinutes: 1, temporality: "delta", durations: "histogram" },
  alerts: { ...signal, minSeverity: "warning", sendCleared: false },
  items: { ...signal, scope: "all" },
  traces: { ...signal },
  headerValue: "set",
  status: {
    error: null,
    metrics: { lastExportAt: null, failuresLastHour: 0 },
    logs: { lastExportAt: null, failuresLastHour: 0 },
    traces: { lastExportAt: null, failuresLastHour: 0 },
  },
});

beforeEach(() => {
  window = new Window({ url: `${ENGINE}/dashboard/workspace/telemetry` });
  window.document.head.innerHTML = '<meta name="paws-csrf" content="token-1">';
  for (const name of GLOBALS) {
    saved.set(name, host[name]);
    host[name] = name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  view = { available: false, enabled: false };
  requests = [];
  globalThis.fetch = (async (_url: URL | string, init: RequestInit = {}) => {
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method: init.method ?? "GET", body });
    if (body) view = { ...view, enabled: body.enabled };
    return Response.json(stored());
  }) as typeof fetch;
  setSettingsAdmin(true);
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) host[name] = value;
  saved.clear();
  setPluginPageHidden("telemetry", false);
  setSettingsAdmin(false);
  await window.happyDOM.close();
});

const listed = () => workspacePages().some((page) => page.id === "telemetry");

function mounted() {
  const root = window.document.createElement("div") as unknown as HTMLElement;
  createTelemetrySettings().mount(root, ENGINE);
  return root;
}

test("without its plugin and with the export off, the Telemetry page is left out", async () => {
  await checkTelemetryPage(ENGINE);
  expect(listed()).toBe(false);
  expect(openableSettingsPages().some((page) => page.id === "telemetry")).toBe(false);
  expect(searchSettings("OpenTelemetry")).toEqual([]);
});

test("the Telemetry page stays while its plugin runs, or while an export is still on", async () => {
  view = { available: true, enabled: false };
  await checkTelemetryPage(ENGINE);
  expect(listed()).toBe(true);
  view = { available: false, enabled: true };
  await checkTelemetryPage(ENGINE);
  expect(listed()).toBe(true);
  expect(searchSettings("OpenTelemetry").map((match) => match.id)).toEqual(["telemetry"]);
});

test("a page opened without the plugin shows no settings, only where to install it", async () => {
  const root = mounted();
  await waitFor(() => root.querySelector("[data-telemetry-missing]"), { what: "missing notice" });
  expect(root.textContent).toContain("Telemetry export needs the OpenTelemetry plugin.");
  expect(root.querySelector("a")?.getAttribute("href")).toContain("/workspace/plugins");
  expect(root.querySelector("form, input, select, button")).toBeNull();
  expect(root.textContent).not.toContain("Export OpenTelemetry");
  expect(listed()).toBe(false);
});

test("an export left on without its plugin can be turned off, and then the page goes", async () => {
  view = { available: false, enabled: true };
  const root = mounted();
  const off = await waitFor(
    () => root.querySelector<HTMLButtonElement>('[data-telemetry="off"]'),
    { what: "Turn off" },
  );
  expect(root.textContent).toContain("It has stopped because its plugin isn't running.");
  expect(listed()).toBe(true);
  off!.click();
  await waitFor(() => root.querySelector("[data-telemetry-missing]"), { what: "missing notice" });
  expect(requests.at(-1)).toMatchObject({ method: "PUT", body: { enabled: false } });
  expect(listed()).toBe(false);
});
