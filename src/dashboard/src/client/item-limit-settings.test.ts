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
  window.document.body.innerHTML = `${renderSettingsPage("item-limits")}<div id="page-chrome"></div>`;
  const root = window.document.querySelector("#item-limit-settings") as unknown as HTMLElement;
  createItemLimitSettings().mount(root, "http://127.0.0.1:8787");
  await settle();
  return root;
}

const input = (root: HTMLElement, name: string) =>
  root.querySelector<HTMLInputElement>(`[name="${name}"]`)!;
const text = (selector: string) => window.document.querySelector(selector)?.textContent ?? null;

function setValue(root: HTMLElement, name: string, value: string) {
  const field = input(root, name);
  field.value = value;
  field.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
}

async function send(root: HTMLElement, type: "submit" | "reset" = "submit") {
  root
    .querySelector("#item-limits-settings-form")!
    .dispatchEvent(new window.Event(type, { bubbles: true, cancelable: true }) as never);
  await settle();
}

test("the page shows the saved values, units, defaults and what each limit does", async () => {
  const root = await mounted();
  expect(requests.map((request) => request.url)).toEqual([
    "http://127.0.0.1:8787/api/settings/item-limits",
  ]);
  expect(input(root, "turns").value).toBe("20");
  expect(input(root, "spendUsd").value).toBe("");
  expect([...root.querySelectorAll(".settings-unit")].map((unit) => unit.textContent)).toEqual([
    "turns",
    "USD",
  ]);
  expect(text("#item-limit-spend-default")).toBe("Default no limit (empty or 0)");
  expect(input(root, "turns").getAttribute("aria-describedby")).toBe(
    "item-limit-turns-hint item-limit-turns-default",
  );
  for (const copy of [
    "Agent turns per issue",
    "Agent spend per issue",
    "Paws asks before starting another agent turn",
    "While a limit is on, a value in a repository's .agents/paws.yaml wins for that repository",
  ])
    expect(root.textContent).toContain(copy);
  expect(text("#settings-head-actions")).toBe("");
});

test("saving calls the PUT route with both values and shows the saved state", async () => {
  const root = await mounted();
  setValue(root, "spendUsd", "0");
  await send(root);
  const put = requests.at(-1)!;
  expect(put.url).toBe("http://127.0.0.1:8787/api/settings/item-limits");
  expect(put.init.method).toBe("PUT");
  expect((put.init.headers as Record<string, string>)["x-paws-csrf"]).toBe("token-1");
  expect(JSON.parse(String(put.init.body))).toEqual({ turns: 20, spendUsd: 0 });
  expect(text('#item-limits-feedback[role="status"]')).toBe("Item limits saved.");
});

test("out-of-range input shows the route's message and keeps the typed value", async () => {
  const root = await mounted();
  setValue(root, "turns", "5000");
  await send(root);
  expect(requests.map((request) => request.init.method ?? "GET")).toEqual(["GET", "PUT"]);
  expect(text('#item-limits-feedback [role="alert"]')).toBe(
    "Item limit turns must be at most 1000",
  );
  expect(input(root, "turns").value).toBe("5000");
});

test("a part of a number is marked under its field and saves nothing, and Discard undoes it", async () => {
  const root = await mounted();
  setValue(root, "spendUsd", "2.5");
  await send(root);
  expect(requests).toHaveLength(1);
  expect(text("#item-limit-spend-error")).toBe(
    "Enter a whole number, or leave it empty for no limit.",
  );
  expect(input(root, "spendUsd").getAttribute("aria-invalid")).toBe("true");
  expect(text("#item-limits-feedback")).toBe("Not saved. Fix the marked field.");
  await send(root, "reset");
  expect(input(root, "spendUsd").value).toBe("");
  expect(input(root, "spendUsd").hasAttribute("aria-invalid")).toBe(false);
  expect(text("#item-limits-feedback")).toBe("All changes saved");
});

test("a failed read offers Retry and shows no save bar", async () => {
  const working = globalThis.fetch;
  globalThis.fetch = (async () => new Response("<html></html>", { status: 502 })) as never;
  const root = await mounted();
  expect(root.querySelector('[role="alert"]')!.textContent).toBe("Couldn't load item limits.Retry");
  expect(text("#item-limits-save")).toBeNull();
  globalThis.fetch = working;
  root.querySelector<HTMLButtonElement>("[data-item-limits-reload]")!.click();
  await settle();
  expect(input(root, "turns").value).toBe("20");
  expect(text("#item-limits-save")).toBe("Save changes");
});

test("a member sees the values but can't edit or save them", async () => {
  setSettingsAdmin(false);
  const root = await mounted();
  expect(input(root, "turns").value).toBe("20");
  expect(input(root, "turns").disabled).toBe(true);
  expect(text("#item-limits-save")).toBeNull();
  expect(text("#settings-head-actions")).toBe("View only");
  expect(root.textContent).toContain("Only workspace admins can change item limits.");
  await send(root);
  expect(requests).toHaveLength(1);
});

test("the workspace save bar counts edited fields and clears after discard", async () => {
  const root = await mounted();
  const save = () => window.document.querySelector("#workspace-save #item-limits-save");
  expect(save()?.hasAttribute("disabled")).toBe(true);
  expect(text("#item-limits-discard")).toBeNull();
  setValue(root, "turns", "100");
  setValue(root, "spendUsd", "1");
  await settle();
  expect(text("#item-limits-feedback")).toBe("2 unsaved changes");
  expect(text("#item-limits-discard")).toBe("Discard");
  expect(save()?.hasAttribute("disabled")).toBe(false);
  setValue(root, "turns", "20");
  await settle();
  expect(text("#item-limits-feedback")).toBe("1 unsaved change");
  await send(root, "reset");
  expect(text("#item-limits-feedback")).toBe("All changes saved");
  expect(save()?.hasAttribute("disabled")).toBe(true);
  expect(input(root, "spendUsd").value).toBe("");
  expect(requests).toHaveLength(1);
});

test("edits made while a save is in flight stay unsaved", async () => {
  const root = await mounted();
  const response = Promise.withResolvers<Response>();
  globalThis.fetch = (() => response.promise) as unknown as typeof fetch;
  setValue(root, "turns", "30");
  const submit = send(root);
  setValue(root, "turns", "40");
  response.resolve(Response.json({ saved: { turns: 30 } }));
  await submit;
  expect(input(root, "turns").value).toBe("40");
  expect(text("#item-limits-feedback")).toBe("1 unsaved change");
  await send(root, "reset");
  expect(input(root, "turns").value).toBe("30");
});
