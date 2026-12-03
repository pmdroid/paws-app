import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createAlertSettings } from "./alert-settings";
import { unmountReactRoots } from "./react-roots";
import { renderSettingsPage, setSettingsAdmin, settingsRedirect } from "./settings-pages";

const ENGINE = "http://127.0.0.1:8787";
const GLOBALS = ["window", "document", "location", "Element", "HTMLElement", "Event"] as const;
const KINDS = [
  { id: "dead_outbox", label: "Outbox delivery failed permanently" },
  { id: "merge_stalled", label: "Merge queue is stalled" },
];

let window: Window;
const saved = new Map<string, unknown>();
const realFetch = globalThis.fetch;
let calls: { method: string; path: string; body: unknown }[];
let stored: Record<string, unknown>;
let channels: Response;
let testResult: Response;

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
  stored = {
    slack: {
      ...{ enabled: true, channelId: "C1", channelName: "alerts" },
      ...{ minSeverity: "critical", sendCleared: true },
    },
    muted: [],
  };
  channels = Response.json({
    channels: [
      { id: "C1", name: "alerts", isMember: true },
      { id: "C2", name: "ops", isMember: false },
    ],
  });
  testResult = Response.json({ ok: false, error: "not_in_channel" }, { status: 502 });
  globalThis.fetch = (async (url: URL | string, init: RequestInit = {}) => {
    const path = new URL(String(url)).pathname;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init.method ?? "GET", path, body });
    if (path.endsWith("/slack-channels")) return channels;
    if (path.endsWith("/test")) return testResult;
    if (init.method === "PUT") stored = body;
    return Response.json({ ...stored, kinds: KINDS });
  }) as typeof fetch;
});

afterEach(async () => {
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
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
  expect(calls.map((call) => call.path).toSorted()).toEqual([
    "/api/settings/alerts",
    "/api/settings/alerts/slack-channels",
  ]);
  const options = [...root.querySelectorAll("#alerts-channel option")].map((o) => o.textContent);
  expect(options).toEqual(["Choose a channel", "#alerts", "#ops · Paws isn't in this channel"]);
  expect(root.querySelector<HTMLSelectElement>("#alerts-channel")!.value).toBe("C1");
  expect(root.querySelector<HTMLSelectElement>("#alerts-severity")!.value).toBe("critical");
  expect(root.querySelectorAll("[data-alerts-muted] input").length).toBe(2);
  expect(save(root).disabled).toBe(true);
});

test("saving sends the PUT with the changed fields", async () => {
  const root = await mounted();
  change(root, "#alerts-channel", (input) => (input.value = "C2"));
  expect(root.querySelector("[data-alerts-not-member]")?.textContent).toContain(
    "Invite @Paws to #ops",
  );
  change(root, "#alerts-severity", (input) => (input.value = "warning"));
  expect(save(root).disabled).toBe(false);
  submit(root);
  await until(() => root.textContent?.includes("Alert settings saved.") ?? false);
  expect(calls.at(-1)).toMatchObject({
    method: "PUT",
    body: { slack: { channelId: "C2", channelName: "ops", minSeverity: "warning" }, muted: [] },
  });
  expect(save(root).disabled).toBe(true);
});

test("a test failure with not_in_channel shows the invite text", async () => {
  const root = await mounted();
  root.querySelector<HTMLButtonElement>("[data-alerts-test]")!.click();
  await until(() => root.querySelector('[data-alerts-test-result][role="alert"]') !== null);
  expect(calls.at(-1)).toMatchObject({ method: "POST", path: "/api/settings/alerts/test" });
  expect(root.querySelector("[data-alerts-test-result]")?.textContent).toContain(
    "Invite @Paws to #alerts",
  );
});

test("muting a kind updates muted", async () => {
  const root = await mounted();
  change(root, '[name="mute:merge_stalled"]', (input) => (input.checked = true));
  expect(save(root).disabled).toBe(false);
  submit(root);
  await until(() => calls.some((call) => call.method === "PUT"));
  expect(calls.find((call) => call.method === "PUT")?.body).toMatchObject({
    muted: ["merge_stalled"],
  });
});

test("without a Slack connection the section links to Connect Slack", async () => {
  channels = Response.json({ ok: false, error: "slack_not_connected" }, { status: 400 });
  const root = await mounted();
  expect(root.querySelector("#alerts-channel")).toBeNull();
  expect(root.querySelector("[data-alerts-connect]")?.getAttribute("href")).toBe(
    "/dashboard/workspace/integrations",
  );
});

test("non-admins don't see the page", () => {
  setSettingsAdmin(false);
  expect(renderSettingsPage("alerts")).not.toContain("alert-settings");
  expect(settingsRedirect("/workspace/alerts")).toBe("/settings/account");
});
