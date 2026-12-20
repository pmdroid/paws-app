import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createItemLimitSettings, type ItemLimitSettings } from "./item-limit-settings";
import { renderSettingsPage, setSettingsAdmin } from "./settings-pages";
import { unmountReactRoots } from "./react-roots";

const SETTINGS: ItemLimitSettings = { saved: { turns: 20 } };

let window: Window;
const saved = new Map<string, unknown>();
const realFetch = globalThis.fetch;
const GLOBALS = ["window", "document", "Element", "HTMLElement", "Event"] as const;
let requests: { url: string; init: RequestInit }[];
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  setSettingsAdmin(true);
  window = new Window({ url: "http://127.0.0.1:8787/workspace/item-limits" });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  window.document.head.innerHTML = '<meta name="paws-csrf" content="token-1">';
  requests = [];
  globalThis.fetch = (async (url: URL | string, init: RequestInit) => {
    requests.push({ url: String(url), init });
    if (!init.body) return Response.json(SETTINGS);
    const body = JSON.parse(String(init.body)) as ItemLimitSettings["saved"];
    if ((body.turns ?? 0) > 1_000)
      return Response.json({ error: "Item limit turns must be at most 1000" }, { status: 400 });
    return Response.json({ ...SETTINGS, saved: body });
  }) as typeof fetch;
});

afterEach(async () => {
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  await window.happyDOM.close();
  setSettingsAdmin(true);
});

async function mounted() {
  const root = window.document.createElement("div") as unknown as HTMLElement;
  window.document.body.appendChild(root as never);
  createItemLimitSettings().mount(root, "http://127.0.0.1:8787");
  await settle();
  return root;
}

const input = (root: HTMLElement, name: string) =>
  root.querySelector<HTMLInputElement>(`[name="${name}"]`)!;

function setValue(root: HTMLElement, name: string, value: string) {
  const field = input(root, name);
  field.value = value;
  field.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
}

async function submit(root: HTMLElement) {
  root
    .querySelector("#item-limit-form")!
    .dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as never);
  await settle();
}

test("the page shows the saved values, No limit for an empty field and what each limit does", async () => {
  expect(renderSettingsPage("item-limits")).toContain('id="item-limit-settings"');
  const root = await mounted();
  expect(requests.map((request) => request.url)).toEqual([
    "http://127.0.0.1:8787/api/settings/item-limits",
  ]);
  expect(input(root, "turns").value).toBe("20");
  expect(input(root, "spendUsd").value).toBe("");
  expect(input(root, "spendUsd").getAttribute("placeholder")).toBe("No limit");
  expect(root.querySelector("#item-limit-turns-current")!.textContent).toBe("Now: 20 turns");
  expect(root.querySelector("#item-limit-spend-current")!.textContent).toBe("Now: No limit");
  for (const text of [
    "Agent turns per issue",
    "Agent spend per issue, USD",
    "Paws asks before starting another agent turn",
    "Leave it empty or enter 0 for no limit.",
    "While a limit is on, a value in a repository's .agents/paws.yaml wins for that repository",
  ])
    expect(root.textContent).toContain(text);
});

test("saving calls the PUT route with both values and shows the saved state", async () => {
  const root = await mounted();
  setValue(root, "spendUsd", "0");
  await submit(root);
  const put = requests.at(-1)!;
  expect(put.url).toBe("http://127.0.0.1:8787/api/settings/item-limits");
  expect(put.init.method).toBe("PUT");
  expect((put.init.headers as Record<string, string>)["x-paws-csrf"]).toBe("token-1");
  expect(JSON.parse(String(put.init.body))).toEqual({ turns: 20, spendUsd: 0 });
  expect(root.querySelector('[role="status"]')!.textContent).toBe("Saved");
});

test("out-of-range input shows the route's message and keeps the saved values", async () => {
  const root = await mounted();
  setValue(root, "turns", "5000");
  await submit(root);
  expect(requests.map((request) => request.init.method ?? "GET")).toEqual(["GET", "PUT"]);
  expect(root.querySelector('[role="alert"]')!.textContent).toBe(
    "Item limit turns must be at most 1000",
  );
  expect(input(root, "turns").value).toBe("5000");
});

test("a member sees the values but can't edit or save them", async () => {
  setSettingsAdmin(false);
  expect(renderSettingsPage("item-limits")).toContain('id="item-limit-settings"');
  const root = await mounted();
  expect(input(root, "turns").value).toBe("20");
  expect(input(root, "turns").disabled).toBe(true);
  expect(root.querySelector('button[type="submit"]')).toBeNull();
  expect(root.textContent).toContain("Only workspace admins can change item limits.");
  await submit(root);
  expect(requests).toHaveLength(1);
});
