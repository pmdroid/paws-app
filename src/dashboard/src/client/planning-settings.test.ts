import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createPlanningSettings } from "./planning-settings";
import { setSettingsAdmin } from "./settings-pages";

let window: Window;
const realFetch = globalThis.fetch;
const saved = new Map<string, unknown>();
const GLOBALS = ["window", "document", "Element", "HTMLElement", "Event"] as const;
let requests: { method: string; path: string; body: unknown }[];

beforeEach(() => {
  window = new Window({ url: "http://127.0.0.1:8787/dashboard/workspace/splits" });
  window.document.head.innerHTML = '<meta name="paws-csrf" content="token-1">';
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  requests = [];
  let stored = { enabled: false };
  globalThis.fetch = (async (url: URL | string, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method: init.method ?? "GET", path: new URL(String(url)).pathname, body });
    if (body) stored = body;
    return Response.json(stored);
  }) as typeof fetch;
});

afterEach(async () => {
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
  createPlanningSettings().mount(root, "http://127.0.0.1:8787");
  await until(() => root.querySelector("#planning-sessions") !== null);
  return root;
}

test("an admin turns planning sessions on from off", async () => {
  setSettingsAdmin(true);
  const root = await mounted();
  const toggle = root.querySelector<HTMLInputElement>("#planning-sessions")!;
  expect(toggle.checked).toBe(false);
  expect(toggle.disabled).toBe(false);
  expect(root.textContent).toContain("Planning sessions (experimental)");
  expect(root.textContent).not.toContain("Only a workspace admin can change this.");
  toggle.checked = true;
  toggle.dispatchEvent(new window.Event("change", { bubbles: true }) as never);
  await until(() => root.textContent?.includes("Planning sessions setting saved.") ?? false);
  expect(requests.at(-1)).toEqual({
    method: "PUT",
    path: "/api/settings/planning",
    body: { enabled: true },
  });
  expect(root.querySelector<HTMLInputElement>("#planning-sessions")!.checked).toBe(true);
});

test("a member sees the switch disabled with the admin hint", async () => {
  const root = await mounted();
  expect(root.querySelector<HTMLInputElement>("#planning-sessions")!.disabled).toBe(true);
  expect(root.querySelector("#planning-sessions-admin")?.textContent).toBe(
    "Only a workspace admin can change this.",
  );
  expect(requests.map((request) => request.method)).toEqual(["GET"]);
});
