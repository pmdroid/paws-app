import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createExperimentalSettings } from "./experimental-settings";
import { unmountReactRoots } from "./react-roots";
import { renderSettingsPage, searchSettings, setSettingsAdmin } from "./settings-pages";

let window: Window;
const realFetch = globalThis.fetch;
const saved = new Map<string, unknown>();
const GLOBALS = ["window", "document", "Element", "HTMLElement", "Event"] as const;
let failing: boolean;
let requests: { method: string; path: string; body: unknown }[];

const SWITCHES = [
  "pr-label-tool",
  "linked-pull-requests",
  "pull-request-artifacts",
  "plugin-system",
];

beforeEach(() => {
  window = new Window({ url: "http://127.0.0.1:8787/dashboard/workspace/experimental" });
  window.document.head.innerHTML = '<meta name="paws-csrf" content="token-1">';
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  requests = [];
  failing = false;
  let flags = { prLabelTool: true, linkedPullRequests: false };
  globalThis.fetch = (async (url: URL | string, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const path = new URL(String(url)).pathname;
    requests.push({ method: init.method ?? "GET", path, body });
    if (failing) return Response.json({ error: "The setting was not saved." }, { status: 500 });
    if (path === "/api/settings/experimental" && body) flags = { ...flags, ...body };
    return Response.json(flags);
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

async function mounted(wait = "#experimental-pr-label-tool") {
  const root = window.document.createElement("div") as unknown as HTMLElement;
  createExperimentalSettings().mount(root, "http://127.0.0.1:8787");
  await until(() => root.querySelector(wait) !== null);
  return root;
}

const toggle = (root: HTMLElement, id: string) =>
  root.querySelector<HTMLInputElement>(`#experimental-${id}[role="switch"]`);

const note = (root: HTMLElement, id: string) =>
  toggle(root, id)!.closest(".ds-setting")?.querySelector('[role="status"], [role="alert"]')
    ?.textContent;

async function flip(root: HTMLElement, id: string, done: string) {
  toggle(root, id)!.checked = true;
  toggle(root, id)!.dispatchEvent(new window.Event("change", { bubbles: true }) as never);
  await until(() => note(root, id) === done);
  expect(toggle(root, id)!.checked).toBe(true);
  return requests.at(-1);
}

test("the page is last in the workspace list", () => {
  setSettingsAdmin(true);
  expect(renderSettingsPage("experimental")).toContain('id="experimental-settings"');
  expect(renderSettingsPage("experimental")).toContain(
    "Features that are still being tried out. Each is off until an admin turns it on.",
  );
});

test("an admin sees every switch with its stored value and each sends its own PUT", async () => {
  setSettingsAdmin(true);
  const root = await mounted();
  expect(SWITCHES.filter((id) => toggle(root, id) === null)).toEqual([]);
  expect(SWITCHES.filter((id) => toggle(root, id)!.checked)).toEqual(["pr-label-tool"]);
  expect(root.querySelector("#experimental-admin")).toBeNull();
  expect(await flip(root, "linked-pull-requests", "Saved")).toEqual({
    method: "PUT",
    path: "/api/settings/experimental",
    body: { linkedPullRequests: true },
  });
  expect(await flip(root, "pull-request-artifacts", "Saved")).toEqual({
    method: "PUT",
    path: "/api/settings/experimental",
    body: { pullRequestArtifacts: true },
  });
  expect(await flip(root, "plugin-system", "Saved. Restart Paws to apply it.")).toEqual({
    method: "PUT",
    path: "/api/settings/experimental",
    body: { pluginSystem: true },
  });
});

test("old provider controls are absent and experimental shutdown leaves VM cleanup running", async () => {
  setSettingsAdmin(true);
  const root = await mounted();
  expect(toggle(root, "standalone-vms")).toBeNull();
  expect(toggle(root, "runner-image")).toBeNull();
  expect(root.querySelector("#experimental-plugin-system-hint")?.textContent).toContain(
    "cleaning up existing VMs",
  );
});

test("a save that fails puts the switch back and says why in its row", async () => {
  setSettingsAdmin(true);
  const root = await mounted();
  failing = true;
  toggle(root, "plugin-system")!.checked = true;
  toggle(root, "plugin-system")!.dispatchEvent(
    new window.Event("change", { bubbles: true }) as never,
  );
  await until(() => note(root, "plugin-system") === "The setting was not saved.");
  expect(toggle(root, "plugin-system")!.checked).toBe(false);
  expect(toggle(root, "plugin-system")!.disabled).toBe(false);
  expect(note(root, "pr-label-tool")).toBeUndefined();
});

test("settings that could not load offer another try", async () => {
  setSettingsAdmin(true);
  failing = true;
  const root = await mounted("[data-experimental-reload]");
  expect(root.querySelector('[role="alert"]')?.textContent).toBe("The setting was not saved.");
  failing = false;
  root
    .querySelector("[data-experimental-reload]")!
    .dispatchEvent(new window.Event("click", { bubbles: true }) as never);
  await until(() => toggle(root, "pr-label-tool") !== null);
  expect(root.querySelector('[role="alert"]')).toBeNull();
});

test("a member sees the switches disabled with the admin hint and sends no PUT", async () => {
  const root = await mounted();
  const shown = SWITCHES.flatMap((id) => toggle(root, id) ?? []);
  expect(shown.length).toBe(SWITCHES.length);
  expect(shown.every((input) => input.disabled)).toBe(true);
  expect(root.querySelector("#experimental-admin")?.textContent).toBe(
    "Only a workspace admin can change this.",
  );
  expect(requests.map(({ method, path }) => `${method} ${path}`).sort()).toEqual([
    "GET /api/settings/experimental",
  ]);
});

test("Connections is absent from Experimental settings and search", async () => {
  setSettingsAdmin(true);
  const root = await mounted();
  expect(toggle(root, "connections")).toBeNull();
  // MCP connections and Integrations match the word; the experimental Connections switch doesn't.
  expect(searchSettings("connections")).toEqual([
    { id: "account", name: "Your account", section: "MCP connections" },
    { id: "integrations", name: "Integrations", section: null },
  ]);
});
