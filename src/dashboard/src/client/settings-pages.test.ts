import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { bundledAgents } from "../../../../test/installed-agents-fixture";
import { createBriefSettings } from "./brief-settings";
import { createHookSettings, type HookListing } from "./hooks";
import { render } from "./render";
import { parseRoute, routeHref } from "./route";
import {
  SETTINGS_PAGES,
  USER_SETTINGS_PAGES,
  WORKSPACE_PAGES,
  renderSettingsPage,
  searchSettings,
  ownSettingsPages,
  workspacePages,
  setSettingsAdmin,
  settingsQuery,
  settingsRedirect,
  settingsSearchPath,
  shownSettingsPage,
} from "./settings-pages";
import { createSkillSettings, type SkillListing } from "./skills";
import { unmountReactRoots } from "./react-roots";
import { initializeWorkspaceAccess } from "./workspace";

const MOVED = ["brief-settings", "skill-settings", "hook-settings"];

test("the Agents page sends sign-in to Agent accounts, not to each runner", () => {
  setSettingsAdmin(true);
  const html = renderSettingsPage("agents");
  expect(html).toContain("Sign in to each agent in Settings › Agent accounts.");
  expect(html).not.toContain("per runner");
});

test("Settings opens on Your account and Workspace opens on Agents", () => {
  setSettingsAdmin(true);
  expect(SETTINGS_PAGES.map((page) => page.id)).not.toContain("decisions");
  expect(SETTINGS_PAGES.map((page) => page.name)).not.toContain("Decisions");
  expect(parseRoute("/settings")).toEqual({ view: "settings" });
  expect(parseRoute("/settings/decisions")).toEqual({ view: "settings" });
  expect(parseRoute("/workspace")).toEqual({ view: "workspace" });
  expect(
    render({ route: { view: "settings" }, phase: "ready", error: null, engineUrl: ENGINE }).content,
  ).toContain("<h1>Settings</h1>");
  expect(
    render({ route: { view: "workspace" }, phase: "ready", error: null, engineUrl: ENGINE })
      .content,
  ).toContain("<h1>Agents</h1>");
});

test("an old settings link to a workspace page opens Workspace for admins and Your account for members", () => {
  setSettingsAdmin(true);
  expect(settingsRedirect("/settings/merging")).toBe("/workspace/merging");
  expect(settingsRedirect("/settings/account")).toBeNull();
  expect(settingsRedirect("/workspace/merging")).toBeNull();
  expect(settingsRedirect("/workspace/workspace")).toBe("/workspace/integrations");
  expect(settingsRedirect("/settings/workspace")).toBe("/workspace/integrations");
  expect(settingsRedirect("/workspace/repositories")).toBe("/workspace/agents");
  expect(settingsRedirect("/workspace/closeout")).toBe("/workspace/agents");
  expect(SETTINGS_PAGES.map((page) => page.name)).not.toContain("Workspace access");
  setSettingsAdmin(false);
  expect(settingsRedirect("/workspace/workspace")).toBe("/settings/account");
  expect(settingsRedirect("/settings/merging")).toBe("/settings/account");
  expect(settingsRedirect("/workspace/merging")).toBe("/settings/account");
  expect(settingsRedirect("/workspace")).toBe("/settings/account");
  expect(settingsRedirect("/settings/repositories")).toBe("/workspace/agents");
  expect(settingsRedirect("/settings/agent-accounts")).toBeNull();
});

test("settings search matches page names, descriptions and control labels without regard to case", () => {
  setSettingsAdmin(true);
  expect(searchSettings("MERGE").map((match) => match.id)).toContain("merging");
  expect(searchSettings("merging")).toEqual([{ id: "merging", name: "Merging", section: null }]);
  expect(searchSettings("lane")).toEqual([
    { id: "merging", name: "Merging", section: "Merge lanes" },
  ]);
  expect(searchSettings("tailnet").map((match) => match.id)).toEqual(["runner-vms"]);
  expect(searchSettings("no such control")).toEqual([]);
  expect(searchSettings("  ").length).toBe(workspacePages().length + USER_SETTINGS_PAGES.length);
  expect(searchSettings("allowed tools")).toEqual([]);
  setSettingsAdmin(false);
  expect(searchSettings("lane")).toEqual([]);
  expect(searchSettings("setup token").map((match) => match.id)).toEqual(["agent-accounts"]);
});

test("settings search keeps the query in ?q= and opens the page holding a matched control", () => {
  setSettingsAdmin(true);
  expect(settingsQuery("?q=lane")).toBe("lane");
  expect(settingsQuery("")).toBe("");
  expect(settingsSearchPath({ view: "workspace", page: "agents" }, "lane")).toBe(
    "/workspace/merging?q=lane",
  );
  expect(settingsSearchPath({ view: "settings", page: "account" }, "Merge lanes")).toBe(
    "/workspace/merging?q=Merge%20lanes",
  );
  expect(settingsSearchPath({ view: "workspace", page: "merging" }, "pull")).toBe(
    "/workspace/merging?q=pull",
  );
  expect(settingsSearchPath({ view: "workspace", page: "agents" }, "zzz")).toBe(
    "/workspace/agents?q=zzz",
  );
  expect(settingsSearchPath({ view: "workspace", page: "merging" }, "")).toBe("/workspace/merging");
  expect(parseRoute("/workspace/merging")).toEqual({ view: "workspace", page: "merging" });
});

test("each plugin has its own page under Workspace › Plugins", () => {
  const route = { view: "workspace", page: "plugins", plugin: "vm-provider:harbor" } as const;
  expect(parseRoute("/workspace/plugins/vm-provider/harbor")).toEqual(route);
  expect(routeHref(route)).toEndWith("/workspace/plugins/vm-provider/harbor");
  expect(parseRoute("/workspace/plugins/vm-provider")).toEqual({
    view: "workspace",
    page: "plugins",
  });
  const page = () => {
    const doc = new Window().document;
    doc.body.innerHTML = render({ route, phase: "ready", error: null, engineUrl: ENGINE }).content;
    return doc;
  };
  setSettingsAdmin(true);
  expect(page().querySelector("#plugin-page")?.getAttribute("data-plugin")).toBe(route.plugin);
  expect(page().querySelector("#plugin-connection")).not.toBeNull();
  expect(page().querySelector("#plugin-packages")).toBeNull();
  setSettingsAdmin(false);
  expect(page().querySelector("#plugin-page")).not.toBeNull();
  expect(page().querySelector("#plugin-connection")).toBeNull();
  setSettingsAdmin(true);
});

test("Agent instructions holds the brief, then skills, then hooks", () => {
  expect(SETTINGS_PAGES.find((page) => page.id === "brief")).toMatchObject({
    id: "brief",
    name: "Agent instructions",
    description: "What coding agents are told: the brief, skills and hooks.",
  });
  const html = renderSettingsPage("brief");
  expect(html).toContain(
    '<p class="settings-lede">What coding agents are told: the brief, skills and hooks.</p>',
  );
  const order = MOVED.map((id) => html.indexOf(`id="${id}"`));
  expect(order.every((at) => at >= 0)).toBe(true);
  expect(order).toEqual([...order].sort((a, b) => a - b));
});

test("every Settings and Workspace page shows its title and description with tabs on directory pages", () => {
  setSettingsAdmin(true);
  for (const page of SETTINGS_PAGES) {
    const doc = new Window().document;
    doc.body.innerHTML = renderSettingsPage(page.id);
    const directory =
      page.id === "overview" || page.id === "account" || page.id === "agent-accounts";
    expect(doc.querySelectorAll("nav").length).toBe(directory ? 1 : 0);
    if (directory) {
      expect(doc.querySelector("nav [aria-current]")?.textContent).toBe(page.name);
      expect(doc.querySelector("h1")?.textContent).toBe(
        page.id === "overview" ? "Workspace" : "Settings",
      );
      continue;
    }
    expect(doc.querySelector("h1")?.textContent).toBe(page.name);
    expect(doc.querySelector("h1 + p")?.textContent).toBe(page.description);
  }
});

test("Overview is an admin Workspace page independent of experiments", () => {
  for (const admin of [true, false]) {
    setSettingsAdmin(admin);
    expect(shownSettingsPage({ view: "settings" })).toBe("account");
    expect(
      render({ route: { view: "settings" }, phase: "ready", error: null, engineUrl: ENGINE }).title,
    ).toBe("Paws status · Your account");
    expect(parseRoute("/settings/overview")).toEqual({ view: "settings" });
    expect(parseRoute("/workspace/overview")).toEqual({ view: "workspace", page: "overview" });
    expect(ownSettingsPages().map((page) => page.id)).not.toContain("overview");
    expect(shownSettingsPage({ view: "workspace" })).toBe(admin ? "agents" : "account");
    if (admin) {
      expect(shownSettingsPage({ view: "workspace", page: "overview" })).toBe("overview");
      expect(renderSettingsPage("overview")).toContain('<div id="settings-overview"></div>');
      expect(settingsRedirect("/settings/overview")).toBe("/workspace/overview");
      expect(settingsRedirect("/workspace/overview")).toBeNull();
      expect(workspacePages().filter((page) => page.id === "overview")).toHaveLength(1);
      expect(workspacePages()[0]?.id).toBe("overview");
      expect(searchSettings("overview").map((match) => match.id)).toEqual(["overview"]);
    } else {
      expect(shownSettingsPage({ view: "workspace", page: "overview" })).toBe("account");
      expect(renderSettingsPage("overview")).not.toContain("settings-overview");
      expect(settingsRedirect("/settings/overview")).toBe("/settings/account");
      expect(settingsRedirect("/workspace/overview")).toBe("/settings/account");
      expect(searchSettings("overview")).toEqual([]);
      expect(searchSettings("more workspace settings")).toEqual([]);
    }
  }
  setSettingsAdmin(true);
});

test("a member can open Agents and lands on Your account for admin pages", () => {
  setSettingsAdmin(false);
  expect(renderSettingsPage("agents")).toContain('id="agent-settings"');
  const account = USER_SETTINGS_PAGES.find((entry) => entry.id === "account")!;
  for (const page of WORKSPACE_PAGES.filter(
    (entry) =>
      !["agents", "item-limits", "issue-vms", "splits", "plugins", "experimental"].includes(
        entry.id,
      ),
  )) {
    const doc = new Window().document;
    doc.body.innerHTML = renderSettingsPage(page.id);
    expect(doc.querySelector("nav [aria-current]")?.textContent).toBe(account.name);
    expect(doc.querySelector("h1")?.textContent).toBe("Settings");
  }
  const route = { view: "workspace", page: "merging" } as const;
  expect(render({ route, phase: "ready", error: null, engineUrl: ENGINE }).title).toBe(
    "Paws status · Your account",
  );
  setSettingsAdmin(true);
  expect(render({ route, phase: "ready", error: null, engineUrl: ENGINE }).title).toBe(
    "Paws status · Merging",
  );
});

test("the Agents page holds no brief, skills or hooks", () => {
  const html = renderSettingsPage("agents");
  for (const id of MOVED) expect(html).not.toContain(`id="${id}"`);
  expect(html).toContain('id="agent-settings"');
});

const BRIEF = {
  template: "Workspace",
  defaultTemplate: "Built-in",
  placeholders: [],
  projects: [],
};
const SKILLS: SkillListing = {
  limitBytes: 1024,
  skills: [
    {
      name: "polish",
      source: { kind: "npm", package: "polish" },
      version: "1.0.0",
      sha256: "a".repeat(64),
      sizeBytes: 512,
      agents: ["claude"],
      removedAt: null,
    },
  ],
};
const HOOKS: HookListing = {
  events: [{ id: "after_edit", label: "After a file edit" }],
  skills: [],
  limit: 20,
  hooks: [
    {
      id: "hook_fmt",
      event: "after_edit",
      matcher: null,
      command: "bun run fmt",
      timeoutSeconds: 60,
      agents: ["claude"],
      skill: null,
    },
  ],
};
const ENGINE = "http://127.0.0.1:8787";
const GLOBALS = ["window", "document", "Element", "HTMLElement", "Event", "confirm"] as const;
const saved = new Map<string, unknown>();
const realFetch = globalThis.fetch;
let window: Window;
let requests: { method: string; path: string }[];
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  setSettingsAdmin(true);
  window = new Window({ url: `${ENGINE}/settings/brief` });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window"
        ? window
        : name === "confirm"
          ? () => true
          : (window as unknown as Record<string, unknown>)[name];
  }
  window.document.head.innerHTML = '<meta name="paws-csrf" content="token-1">';
  requests = [];
  globalThis.fetch = (async (url: URL | string, init: RequestInit) => {
    const path = new URL(String(url)).pathname;
    requests.push({ method: init.method ?? "GET", path });
    if (path === "/api/agents") return Response.json({ admin: true, agents: bundledAgents });
    return Response.json(
      path.endsWith("/brief") ? BRIEF : path.endsWith("/skills") ? SKILLS : HOOKS,
    );
  }) as typeof fetch;
});

test("settings keep the confirmed role during a session refresh and update when it settles", async () => {
  setSettingsAdmin(false);
  const mergingHeading = () => {
    window.document.body.innerHTML = renderSettingsPage("merging");
    return window.document.querySelector("h1")?.textContent;
  };
  for (const [role, before, after] of [
    ["admin", "Settings", "Merging"],
    ["admin", "Merging", "Merging"],
    ["member", "Merging", "Settings"],
  ] as const) {
    const { promise, resolve } = Promise.withResolvers<Response>();
    globalThis.fetch = (() => promise) as unknown as typeof fetch;
    const loaded = initializeWorkspaceAccess(() => null);
    expect(mergingHeading()).toBe(before);
    resolve(Response.json({ role, workspaceId: "w", csrfToken: "t", workspaces: [] }));
    expect(await loaded).toBe(true);
    expect(mergingHeading()).toBe(after);
  }
  globalThis.fetch = (async () =>
    Response.json({
      role: "admin",
      workspaceId: "w",
      csrfToken: "t",
      workspaces: [],
    })) as unknown as typeof fetch;
  expect(await initializeWorkspaceAccess(() => null)).toBe(true);
  globalThis.fetch = (async () => new Response(null, { status: 500 })) as unknown as typeof fetch;
  expect(await initializeWorkspaceAccess(() => null)).toBe(false);
  expect(mergingHeading()).toBe("Settings");
});

afterEach(async () => {
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

test("the brief, skills and hooks load and save from Agent instructions", async () => {
  window.document.body.innerHTML = renderSettingsPage("brief");
  const root = (id: string) => window.document.querySelector(`#${id}`) as unknown as HTMLElement;
  createBriefSettings().mount(root("brief-settings"), ENGINE);
  createSkillSettings().mount(root("skill-settings"), ENGINE);
  createHookSettings().mount(root("hook-settings"), ENGINE);
  await settle();
  expect(requests).toEqual([
    { method: "GET", path: "/api/settings/brief" },
    { method: "GET", path: "/api/settings/skills" },
    { method: "GET", path: "/api/agents" },
    { method: "GET", path: "/api/settings/hooks" },
    { method: "GET", path: "/api/agents" },
  ]);
  expect(root("brief-settings").textContent).toContain("Customized for this workspace");
  expect(root("brief-settings").querySelector("[data-brief='reset']")).not.toBeNull();
  requests = [];
  root("brief-settings")
    .querySelector("#brief-settings-form")!
    .dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as never);
  await settle();
  for (const button of ['[data-skill="remove"]', '[data-hook="remove"]']) {
    (window.document.querySelector(button) as unknown as HTMLButtonElement).click();
    await settle();
  }
  expect(requests).toEqual([
    { method: "PUT", path: "/api/settings/brief" },
    { method: "POST", path: "/api/settings/skills" },
    { method: "POST", path: "/api/settings/hooks" },
  ]);
});

test("Agent instructions leads with the brief source and keeps Hooks usable when Skills fail to load", async () => {
  const posts: unknown[] = [];
  globalThis.fetch = (async (url: URL | string, init: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (path === "/api/agents") return Response.json({ admin: true, agents: [bundledAgents[0]!] });
    if (init.method === "POST") posts.push(JSON.parse(String(init.body)));
    if (path.endsWith("/skills"))
      return Response.json({ error: "Skills could not be read" }, { status: 503 });
    return Response.json(path.endsWith("/brief") ? { ...BRIEF, template: null } : HOOKS);
  }) as typeof fetch;
  window.document.body.innerHTML = renderSettingsPage("brief");
  const root = (id: string) => window.document.querySelector(`#${id}`) as unknown as HTMLElement;
  createBriefSettings().mount(root("brief-settings"), ENGINE);
  createSkillSettings().mount(root("skill-settings"), ENGINE);
  createHookSettings().mount(root("hook-settings"), ENGINE);
  const until = async (done: () => boolean) => {
    while (!done()) await settle();
  };
  await until(() => !!root("hook-settings").querySelector("#hook-add"));
  await until(() => !!root("skill-settings").querySelector('[role="alert"]'));
  await until(() => !!root("brief-settings").querySelector("#brief-template"));
  const brief = root("brief-settings");
  expect(brief.textContent).toContain("Built-in default");
  expect(brief.querySelector("details")).toBeNull();
  expect(brief.querySelector('[data-brief="reset"]')).toBeNull();
  expect(root("skill-settings").textContent).toContain("Skills could not be read");
  const hooks = root("hook-settings");
  hooks.querySelector<HTMLDetailsElement>("#hook-add")!.open = true;
  hooks.querySelector<HTMLInputElement>("#hook-command")!.value = "bun run lint";
  hooks
    .querySelector("#hook-add-form")!
    .dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as never);
  await until(() => posts.length > 0 && !hooks.querySelector('[role="status"]'));
  expect(posts).toEqual([
    {
      action: "add",
      event: "after_edit",
      command: "bun run lint",
      matcher: "",
      timeoutSeconds: "60",
      skill: "",
      agents: ["claude"],
    },
  ]);
  expect(hooks.querySelector<HTMLDetailsElement>("#hook-add")!.open).toBe(false);
});
