import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createAlertSettings } from "./alert-settings";
import { unmountReactRoots } from "./react-roots";
import { renderSettingsPage, setSettingsAdmin, settingsRedirect } from "./settings-pages";

const ENGINE = "http://127.0.0.1:8787";
const GLOBALS = ["window", "document", "location", "Element", "HTMLElement", "Event"] as const;
const KINDS = [{ id: "merge_stalled", label: "Merge queue is stalled" }];

let window: Window;
const saved = new Map<string, unknown>();
const realFetch = globalThis.fetch;
let calls: { method: string; body: unknown }[];
let healthAlerts: Response;

beforeEach(() => {
  setSettingsAdmin(true);
  window = new Window({ url: `${ENGINE}/dashboard/workspace/alerts` });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  window.document.head.innerHTML = '<meta name="paws-csrf" content="token-1">';
  calls = [];
  healthAlerts = Response.json([]);
  const stored = { muted: [] };
  globalThis.fetch = (async (url: URL | string, init: RequestInit = {}) => {
    const path = new URL(String(url), ENGINE).pathname;
    if (path === "/api/alerts") return healthAlerts;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init.method ?? "GET", body });
    expect(path).toBe("/api/settings/alerts");
    return Response.json({ ...(body ?? stored), kinds: KINDS });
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
  await until(() => root.querySelector("#alert-settings-form") !== null);
  return root;
}

function change(root: HTMLElement, selector: string, update: (input: HTMLInputElement) => void) {
  const input = root.querySelector<HTMLInputElement>(selector)!;
  update(input);
  input.dispatchEvent(new window.Event("change", { bubbles: true }) as never);
}

const save = (root: HTMLElement) => root.querySelector<HTMLButtonElement>('button[type="submit"]')!;
const submit = (root: HTMLElement) =>
  root
    .querySelector("#alert-settings-form")!
    .dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as never);

test("the page loads current muted settings", async () => {
  const root = await mounted();
  expect(root.textContent).toContain("No active alerts.");
  expect(root.querySelector('[name="mute:merge_stalled"]')).not.toBeNull();
  expect(save(root).disabled).toBe(true);
});

test("Active shows critical and warning alerts above the settings form", async () => {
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
  expect(Array.from(root.querySelectorAll("h2"), (heading) => heading.textContent)).toEqual([
    "Active",
    "Muted",
  ]);
  const alerts = root.querySelector(".health-alerts")!;
  expect(alerts.closest("form")).toBeNull();
  expect(alerts.querySelector('[data-severity="critical"]')?.textContent).toContain(
    "Runner unavailable",
  );
  expect(alerts.querySelector('[data-severity="warning"]')?.textContent).toContain("Merge stalled");
  expect(save(root).disabled).toBe(true);
});

test("saving muted settings still works when active alerts fail to load", async () => {
  healthAlerts = new Response(null, { status: 503 });
  const root = await mounted();
  expect(root.querySelector(".settings-message.err")?.textContent).toBe(
    "Alerts couldn't be loaded.",
  );
  change(root, '[name="mute:merge_stalled"]', (input) => (input.checked = true));
  expect(save(root).disabled).toBe(false);
  submit(root);
  await until(() => root.textContent?.includes("Alert settings saved.") ?? false);
  expect(calls.at(-1)).toMatchObject({
    method: "PUT",
    body: {
      muted: ["merge_stalled"],
    },
  });
  expect(save(root).disabled).toBe(true);
});

test("non-admins don't see the page", () => {
  setSettingsAdmin(false);
  expect(renderSettingsPage("alerts")).not.toContain("alert-settings");
  expect(settingsRedirect("/workspace/alerts")).toBe("/settings/account");
});
