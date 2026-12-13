import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { unmountReactRoots } from "./react-roots";
import { createSettingsOverview } from "./settings-overview";
import { setExperimentShown, setSettingsAdmin } from "./settings-pages";

let window: Window;
const realFetch = globalThis.fetch;
const saved = new Map<string, unknown>();
const GLOBALS = ["window", "document", "location", "Element", "HTMLElement", "Event"] as const;
const ENGINE = "http://127.0.0.1:8787";
let requests: string[];
let flags: Record<string, boolean>;
let servers: { name: string; enabled: boolean }[];

beforeEach(() => {
  window = new Window({ url: `${ENGINE}/dashboard/settings/overview` });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  requests = [];
  flags = { slackAgent: true, mcpServers: true, prLabelTool: true };
  servers = [
    { name: "Secret Sentry", enabled: true },
    { name: "Datadog", enabled: false },
  ];
  globalThis.fetch = (async (url: URL | string) => {
    const path = new URL(String(url)).pathname;
    requests.push(path);
    if (path === "/api/settings/experimental") return Response.json(flags);
    if (path === "/api/settings/mcp-servers") return Response.json({ servers });
    return Response.json({ error: "Not found" }, { status: 404 });
  }) as typeof fetch;
  setExperimentShown("slackAgent", true);
  setExperimentShown("mcpServers", true);
});

afterEach(async () => {
  window.document.body.innerHTML = "";
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  setSettingsAdmin(false);
  setExperimentShown("mcpServers", false);
  setExperimentShown("slackAgent", false);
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
      `[aria-labelledby="overview-${section}"] [data-overview-link]`,
    ),
  ].map((link) => link.dataset.overviewLink);
const state = (root: HTMLElement, page: string) =>
  root.querySelector(`[data-overview-page="${page}"] .settings-overview-state`)?.textContent;

test("an admin sees personal pages apart from workspace pages, with stored state and real links", async () => {
  setSettingsAdmin(true);
  const { root } = mount();
  expect(ids(root, "personal")).toEqual(["account", "agent-accounts"]);
  expect(ids(root, "workspace")).toEqual([
    "integrations",
    "mcp-servers",
    "agents",
    "members",
    "audit",
    "experimental",
  ]);
  expect(ids(root, "more")).toContain("merging");
  expect(ids(root, "more")).not.toContain("overview");
  expect(
    root
      .querySelector<HTMLAnchorElement>('[data-overview-link="integrations"]')!
      .getAttribute("href"),
  ).toBe("/dashboard/workspace/integrations");
  expect(
    root.querySelector<HTMLAnchorElement>('[data-overview-link="account"]')!.getAttribute("href"),
  ).toBe("/dashboard/settings/account");
  await until(() => state(root, "mcp-servers") === "2 servers · 1 on");
  await until(() => state(root, "experimental") === "Slack agent and connections on · 2 more on");
  expect(root.textContent).not.toContain("Secret Sentry");
  expect([...new Set(requests)].sort()).toEqual([
    "/api/settings/experimental",
    "/api/settings/mcp-servers",
  ]);
});

test("a member sees only the pages they may open, with no admin-only counts or names", async () => {
  setSettingsAdmin(false);
  const { root } = mount();
  expect(ids(root, "personal")).toEqual(["account", "agent-accounts"]);
  expect(ids(root, "workspace")).toEqual(["agents", "experimental"]);
  expect(ids(root, "more")).toEqual(["repositories", "splits", "issue-vms"]);
  await until(() => state(root, "experimental") !== undefined && requests.length > 0);
  await until(() => state(root, "experimental") === "Slack agent and connections on · 2 more on");
  expect(requests).not.toContain("/api/settings/mcp-servers");
  for (const hidden of ["MCP servers", "Members", "Audit history", "Integrations", "server"])
    expect(root.textContent).not.toContain(hidden);
  expect(root.textContent).toContain("Only a workspace admin can change these.");
  expect(state(root, "agents")).toStartWith("View only · ");
});

test("a role or switch change updates the entries at once", async () => {
  setSettingsAdmin(true);
  const { root } = mount();
  expect(ids(root, "workspace")).toContain("mcp-servers");
  setExperimentShown("mcpServers", false);
  expect(ids(root, "workspace")).not.toContain("mcp-servers");
  setSettingsAdmin(false);
  expect(ids(root, "workspace")).toEqual(["agents", "experimental"]);
  setSettingsAdmin(true);
  expect(ids(root, "workspace")).toContain("members");
});

test("switching workspaces clears the previous workspace's state before the new one loads", async () => {
  setSettingsAdmin(true);
  let reader = "workspace-a";
  const { root, overview } = mount(() => reader);
  await until(() => state(root, "mcp-servers") === "2 servers · 1 on");
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const fetched = globalThis.fetch;
  globalThis.fetch = (async (url: URL | string) => {
    await held;
    return fetched(url);
  }) as typeof fetch;
  servers = [];
  reader = "workspace-b";
  overview.mount(root, ENGINE);
  expect(state(root, "mcp-servers")).not.toBe("2 servers · 1 on");
  release();
  await until(() => state(root, "mcp-servers") === "No servers yet");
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
  expect(focused()).toBe("account");
  press("j");
  expect(focused()).toBe("agent-accounts");
  press("j");
  expect(focused()).toBe("integrations");
  press("k");
  expect(focused()).toBe("agent-accounts");
  expect(root.querySelectorAll("[data-overview-link]").length).toBeGreaterThan(10);
});
