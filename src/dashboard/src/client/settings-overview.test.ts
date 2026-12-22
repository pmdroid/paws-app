import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { unmountReactRoots } from "./react-roots";
import { createSettingsOverview, renderOverview } from "./settings-overview";
import { setSettingsAdmin, workspacePages } from "./settings-pages";

let window: Window;
const realFetch = globalThis.fetch;
const saved = new Map<string, unknown>();
const GLOBALS = ["window", "document", "location", "Element", "HTMLElement", "Event"] as const;
const ENGINE = "http://127.0.0.1:8787";
let requests: string[];
let flags: Record<string, boolean>;

beforeEach(() => {
  window = new Window({ url: `${ENGINE}/dashboard/workspace/overview` });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  requests = [];
  flags = { connections: true, prLabelTool: true, pluginSystem: true };
  globalThis.fetch = (async (url: URL | string) => {
    const path = new URL(String(url)).pathname;
    requests.push(path);
    if (path === "/api/settings/experimental") return Response.json(flags);
    return Response.json({ error: "Not found" }, { status: 404 });
  }) as typeof fetch;
});

afterEach(async () => {
  window.document.body.innerHTML = "";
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

function mount(reader = () => "reader-1") {
  const document = window.document as unknown as Document;
  document.body.innerHTML = '<main id="content"><div id="settings-overview"></div></main>';
  const root = document.querySelector<HTMLElement>("#settings-overview")!;
  const overview = createSettingsOverview(reader);
  overview.mount(root, ENGINE);
  return { root, overview, document };
}

const ids = (root: HTMLElement, section: string) =>
  [
    ...root.querySelectorAll<HTMLElement>(
      `[data-overview-group="${section}"] [data-overview-link]`,
    ),
  ].map((link) => link.dataset.overviewLink);
const state = (root: HTMLElement, page: string) =>
  root.querySelector(`[data-overview-page="${page}"] .settings-overview-state`)?.textContent;

test("an admin sees workspace destinations only, with stored state and workspace links", async () => {
  setSettingsAdmin(true);
  const { root } = mount();
  expect([...root.querySelectorAll("h2")].map((heading) => heading.textContent)).toEqual([
    "Services and access",
    "Agents and work",
    "Virtual machines",
    "System",
  ]);
  expect(ids(root, "Services and access")).toEqual([
    "integrations",
    "webhooks",
    "members",
    "audit",
  ]);
  const all = [...root.querySelectorAll<HTMLElement>("[data-overview-link]")];
  for (const link of all)
    expect(link.getAttribute("href")).toBe(`/dashboard/workspace/${link.dataset.overviewLink}`);
  await until(() => state(root, "experimental") === "2 of 4 on");
  expect(root.textContent).not.toContain("Secret Sentry");
  expect([...new Set(requests)].sort()).toEqual(["/api/settings/experimental"]);
});

test("every workspace page has exactly one row, with the first sentence of its description", () => {
  setSettingsAdmin(true);
  const { root } = mount();
  const links = [...root.querySelectorAll<HTMLElement>("[data-overview-link]")];
  expect(links.map((link) => link.dataset.overviewLink!).toSorted()).toEqual(
    workspacePages()
      .map((page) => page.id as string)
      .filter((id) => id !== "overview")
      .toSorted(),
  );
  for (const { id, description } of workspacePages()) {
    if (id === "overview") continue;
    const text = root.querySelector(`[data-overview-page="${id}"] p`)!.textContent!;
    expect(description.startsWith(text)).toBe(true);
    expect(text).not.toMatch(/\. [A-Z]/);
  }
});

test("the Integrations row says how many prerequisites are missing", () => {
  setSettingsAdmin(true);
  const shown = (doctor: { missing: number; checks: number } | null) => {
    const holder = window.document.createElement("div") as unknown as HTMLElement;
    holder.innerHTML = renderOverview({ flags: null, doctor });
    return state(holder, "integrations");
  };
  expect(shown(null)).toBeUndefined();
  expect(shown({ missing: 1, checks: 6 })).toBe("1 prerequisite missing");
  expect(shown({ missing: 0, checks: 6 })).toBe("All 6 prerequisites pass");
});

test("a member gets no entries, names, counts or requests", async () => {
  setSettingsAdmin(false);
  const { root } = mount();
  expect(root.querySelectorAll("[data-overview-link]")).toHaveLength(0);
  expect(root.textContent).toBe("");
  expect(requests).toEqual([]);
});

test("a role change updates the entries at once", async () => {
  setSettingsAdmin(true);
  const { root } = mount();
  setSettingsAdmin(false);
  expect(root.querySelectorAll("[data-overview-link]")).toHaveLength(0);
  for (const hidden of ["Members", "Audit history", "Integrations", "server"])
    expect(root.textContent).not.toContain(hidden);
  setSettingsAdmin(true);
  expect(ids(root, "Services and access")).toContain("members");
});

test("switching workspaces clears the previous workspace's state before the new one loads", async () => {
  setSettingsAdmin(true);
  let reader = "workspace-a";
  const { root, overview } = mount(() => reader);
  await until(() => state(root, "experimental") === "2 of 4 on");
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const fetched = globalThis.fetch;
  globalThis.fetch = (async (url: URL | string) => {
    await held;
    return fetched(url);
  }) as typeof fetch;
  flags = {};
  reader = "workspace-b";
  overview.mount(root, ENGINE);
  expect(state(root, "experimental")).not.toBe("2 of 6 on");
  release();
  await until(() => state(root, "experimental") === "All off");
});

test("j and k move focus between the overview's links in reading order", () => {
  setSettingsAdmin(true);
  const { root, document } = mount();
  const press = (key: string) =>
    document.dispatchEvent(
      new window.KeyboardEvent("keydown", { key, bubbles: true }) as unknown as Event,
    );
  const focused = () => (document.activeElement as HTMLElement | null)?.dataset.overviewLink;
  press("j");
  expect(focused()).toBe("integrations");
  press("j");
  expect(focused()).toBe("webhooks");
  press("k");
  expect(focused()).toBe("integrations");
  expect(root.querySelectorAll("[data-overview-link]").length).toBeGreaterThan(10);
});
