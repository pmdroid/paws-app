import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createAlertSettings } from "./alert-settings";
import { unmountReactRoots } from "./react-roots";
import { renderSettingsPage, setSettingsAdmin, settingsRedirect } from "./settings-pages";

const ENGINE = "http://127.0.0.1:8787";
const GLOBALS = ["window", "document", "location", "Element", "HTMLElement", "Event"] as const;

let window: Window;
const saved = new Map<string, unknown>();
const realFetch = globalThis.fetch;
let requested: string[];
let healthAlerts: Response;

beforeEach(() => {
  setSettingsAdmin(true);
  window = new Window({ url: `${ENGINE}/dashboard/workspace/alerts` });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  requested = [];
  healthAlerts = Response.json([]);
  globalThis.fetch = (async (url: URL | string) => {
    const path = new URL(String(url), ENGINE).pathname;
    requested.push(path);
    expect(path).toBe("/api/alerts");
    return healthAlerts;
  }) as typeof fetch;
});

afterEach(async () => {
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  setSettingsAdmin(false);
  await window.happyDOM.close();
});

async function until(ready: () => boolean) {
  while (!ready()) await new Promise((resolve) => setTimeout(resolve, 0));
}

async function mounted() {
  const root = window.document.createElement("div") as unknown as HTMLElement;
  createAlertSettings().mount(root, ENGINE);
  await until(() => !root.textContent?.includes("Loading active alerts…"));
  return root;
}

test("the page shows active alerts and no muting controls", async () => {
  const root = await mounted();
  expect(root.textContent).toContain("No active alerts.");
  expect(Array.from(root.querySelectorAll("h2"), (heading) => heading.textContent)).toEqual([
    "Active",
  ]);
  expect(root.querySelector("form, input, button")).toBeNull();
  expect(requested).toEqual(["/api/alerts"]);
});

test("Active shows critical and warning alerts", async () => {
  const since = Date.now() - 3_600_000;
  healthAlerts = Response.json([
    {
      id: "runner",
      severity: "critical",
      title: "Runner unavailable",
      detail: "No heartbeat.",
      since,
      count: 2,
    },
    { id: "merge", severity: "warning", title: "Merge stalled", detail: "Waiting for CI.", since },
  ]);
  const root = await mounted();
  const alerts = root.querySelector('[role="alert"]')!;
  expect(alerts.querySelector('[data-severity="critical"]')?.textContent).toContain(
    "Runner unavailable",
  );
  expect(alerts.querySelector('[data-severity="warning"]')?.textContent).toContain("Merge stalled");
  expect(alerts.querySelectorAll('[role="listitem"]')).toHaveLength(2);
});

test("a failed load says the alerts couldn't be loaded and offers another try", async () => {
  healthAlerts = new Response(null, { status: 503 });
  const root = await mounted();
  expect(root.querySelector('[role="alert"]')?.textContent).toBe("Alerts couldn't be loaded.");
  healthAlerts = Response.json([]);
  root.querySelector<HTMLButtonElement>("button")!.click();
  await until(() => root.textContent!.includes("No active alerts."));
  expect(root.querySelector('[role="alert"], button')).toBeNull();
  expect(requested).toEqual(["/api/alerts", "/api/alerts"]);
});

test("non-admins don't see the page", () => {
  setSettingsAdmin(false);
  expect(renderSettingsPage("alerts")).not.toContain("alert-settings");
  expect(settingsRedirect("/workspace/alerts")).toBe("/settings/account");
});
