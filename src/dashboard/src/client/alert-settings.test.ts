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
let channels: Response;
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
  const stored = {
    slack: {
      enabled: true,
      channelId: "C1",
      channelName: "alerts",
      minSeverity: "critical",
      sendCleared: true,
    },
    muted: [],
  };
  channels = Response.json({
    channels: [
      { id: "C1", name: "alerts", isMember: true },
      { id: "C2", name: "ops", isMember: false },
    ],
  });
  globalThis.fetch = (async (url: URL | string, init: RequestInit = {}) => {
    const path = new URL(String(url), ENGINE).pathname;
    if (path === "/api/alerts") return healthAlerts;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init.method ?? "GET", body });
    if (path.endsWith("/slack-channels")) return channels;
    if (path.endsWith("/test"))
      return Response.json({ ok: false, error: "not_in_channel" }, { status: 502 });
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

test("the page loads the settings and channels", async () => {
  const root = await mounted();
  expect(root.textContent).toContain("No active alerts.");
  expect(root.querySelector('#alerts-channel option[value="C2"]')?.textContent).toBe(
    "#ops · Paws isn't in this channel",
  );
  expect(root.querySelector<HTMLSelectElement>("#alerts-channel")!.value).toBe("C1");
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
    "Slack",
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

test("saving Slack and muted settings still works when active alerts fail to load", async () => {
  healthAlerts = new Response(null, { status: 503 });
  const root = await mounted();
  expect(root.querySelector(".settings-message.err")?.textContent).toBe(
    "Alerts couldn't be loaded.",
  );
  change(root, "#alerts-channel", (input) => (input.value = "C2"));
  change(root, "#alerts-severity", (input) => (input.value = "warning"));
  change(root, '[name="mute:merge_stalled"]', (input) => (input.checked = true));
  expect(save(root).disabled).toBe(false);
  submit(root);
  await until(() => root.textContent?.includes("Alert settings saved.") ?? false);
  expect(calls.at(-1)).toMatchObject({
    method: "PUT",
    body: {
      slack: { channelId: "C2", channelName: "ops", minSeverity: "warning" },
      muted: ["merge_stalled"],
    },
  });
  expect(save(root).disabled).toBe(true);
});

test("a test failure with not_in_channel shows the invite text", async () => {
  const root = await mounted();
  root.querySelector<HTMLButtonElement>("[data-alerts-test]")!.click();
  await until(() => root.querySelector('[data-alerts-test-result][role="alert"]') !== null);
  expect(root.querySelector("[data-alerts-test-result]")?.textContent).toContain(
    "Invite @Paws to #alerts",
  );
});

test("without a Slack connection the section links to Connect Slack", async () => {
  channels = Response.json({ ok: false, error: "slack_not_connected" }, { status: 400 });
  const root = await mounted();
  expect(root.querySelector("#alerts-channel")).toBeNull();
  expect(root.querySelector("a")?.textContent).toBe("Connect Slack");
});

test("non-admins don't see the page", () => {
  setSettingsAdmin(false);
  expect(renderSettingsPage("alerts")).not.toContain("alert-settings");
  expect(settingsRedirect("/workspace/alerts")).toBe("/settings/account");
});
