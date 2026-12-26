import { createRequiredAccounts } from "./required-accounts";
import { settingsRedirect } from "./settings-pages";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { bundledAgents } from "../../../../test/installed-agents-fixture";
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
    "required-accounts",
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

test("required accounts are admin-only and the empty page explains the default", async () => {
  setSettingsAdmin(false);
  expect(settingsRedirect("/workspace/required-accounts")).toBe("/settings/account");
  const root = document.body.appendChild(document.createElement("div"));
  const page = createRequiredAccounts();
  page.mount(root, ENGINE);
  expect(requests).toEqual([]);
  setSettingsAdmin(true);
  globalThis.fetch = (async (url: URL) =>
    Response.json(
      url.pathname === "/api/agents"
        ? { admin: true, agents: bundledAgents }
        : { requirements: {}, suggested: ["claude"], members: [] },
    )) as unknown as typeof fetch;
  page.mount(root, ENGINE);
  await until(() => !!root.querySelector("form"));
  expect(root.textContent).toContain("Requirements are off.");
  expect(root.textContent).toContain("No active members.");
});

test("readiness pages show all states, preserve failed edits and save a retry", async () => {
  setSettingsAdmin(true);
  document.body.innerHTML = '<div id="page-chrome"></div><div id="required"></div>';
  document.head.innerHTML = '<meta name="paws-csrf" content="test">';
  const root = document.querySelector<HTMLElement>("#required")!;
  const members = Array.from({ length: 51 }, (_, i) => ({
    name: "Member " + i,
    states: { claude: ["ready", "missing", "wrong_type", "expired"][i % 4] },
  }));
  let fail = true;
  const bodies: unknown[] = [];
  globalThis.fetch = (async (url: URL, init: RequestInit) => {
    if (url.pathname === "/api/agents")
      return Response.json({ admin: true, agents: bundledAgents });
    const data = init.body ? JSON.parse(String(init.body)) : null;
    if (data) {
      bodies.push([new Headers(init.headers).get("x-paws-csrf"), data]);
      if (fail) return Response.json({ error: "Please retry." }, { status: 500 });
    }
    return Response.json({
      members,
      suggested: ["claude"],
      requirements: data?.requirements ?? { claude: "either" },
    });
  }) as typeof fetch;
  createRequiredAccounts().mount(root, ENGINE);
  await until(() => !!root.querySelector("table"));
  expect(root.querySelectorAll("tbody tr")).toHaveLength(50);
  for (const label of ["Ready", "Missing", "Wrong type", "Expired"])
    expect(root.textContent).toContain(label);
  const field = root.querySelector<HTMLSelectElement>("#require-claude")!;
  field.value = "api_key";
  field.dispatchEvent(new Event("change", { bubbles: true }));
  root.querySelector<HTMLButtonElement>('[data-delta="1"]')!.click();
  expect(root.querySelectorAll("tbody tr")).toHaveLength(1);
  const submit = () =>
    root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  submit();
  await until(() => !!document.querySelector('[role="alert"]'));
  expect(document.body.textContent).toContain("Please retry.");
  expect(field.value).toBe("api_key");
  fail = false;
  submit();
  await until(() => root.textContent!.includes("Requirements saved."));
  expect(bodies.at(-1)).toEqual(["test", { requirements: { claude: "api_key" } }]);
  expect(root.querySelector<HTMLSelectElement>("#require-claude")?.value).toBe("api_key");
});

test("the workspace directory filters by section and restores all settings after clearing", () => {
  setSettingsAdmin(true);
  const doc = window.document as unknown as Document;
  doc.body.innerHTML = '<input id="workspace-query"><div id="settings-overview"></div>';
  const root = doc.getElementById("settings-overview")!;
  createSettingsOverview().mount(root, null);
  const query = doc.querySelector<HTMLInputElement>("#workspace-query")!;
  const search = (value: string) => {
    query.value = value;
    query.dispatchEvent(new Event("input"));
    return [...root.querySelectorAll<HTMLElement>("[data-overview-page]:not([hidden])")].map(
      (entry) => entry.dataset.overviewPage,
    );
  };
  expect(search("routing presets")).toEqual(["agents"]);
  expect(search("missing-service-123")).toEqual([]);
  expect(root.querySelector<HTMLElement>('p[role="status"]')?.hidden).toBe(false);
  expect(search("")).toHaveLength(workspacePages().length - 1);
});
