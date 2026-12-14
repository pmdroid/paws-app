import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createBriefSettings } from "./brief-settings";
import { createHookSettings, type HookListing } from "./hooks";
import { render } from "./render";
import { parseRoute } from "./route";
import {
  SETTINGS_PAGES,
  USER_SETTINGS_PAGES,
  WORKSPACE_PAGES,
  renderSettingsPage,
  searchSettings,
  ownSettingsPages,
  workspacePages,
  setExperimentShown,
  setSettingsAdmin,
  settingsQuery,
  settingsRedirect,
  settingsSearchPath,
  shownSettingsPage,
  userSettingsPages,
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
  ).toContain("<h1>Your account</h1>");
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
  expect(SETTINGS_PAGES.map((page) => page.name)).not.toContain("Workspace access");
  setSettingsAdmin(false);
  expect(settingsRedirect("/workspace/workspace")).toBe("/settings/account");
  expect(settingsRedirect("/settings/merging")).toBe("/settings/account");
  expect(settingsRedirect("/workspace/merging")).toBe("/settings/account");
  expect(settingsRedirect("/workspace")).toBe("/settings/account");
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
  expect(searchSettings("  ").length).toBe(SETTINGS_PAGES.length - 3);
  expect(searchSettings("allowed tools")).toEqual([]);
  setExperimentShown("mcpServers", true);
  expect(searchSettings("  ").length).toBe(SETTINGS_PAGES.length - 2);
  expect(searchSettings("allowed tools").map((match) => match.id)).toEqual(["mcp-servers"]);
  setExperimentShown("mcpServers", false);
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

test("Agent instructions holds the brief, then skills, then hooks", () => {
  expect(SETTINGS_PAGES.find((page) => page.id === "brief")).toMatchObject({
    id: "brief",
    name: "Agent instructions",
    description: "What coding agents are told: the brief, skills and hooks.",
  });
  const html = renderSettingsPage("brief");
  expect(html).toContain(
    '<p class="sub">What coding agents are told: the brief, skills and hooks.</p>',
  );
  const order = MOVED.map((id) => html.indexOf(`id="${id}"`));
  expect(order.every((at) => at >= 0)).toBe(true);
  expect(order).toEqual([...order].sort((a, b) => a - b));
});

test("every Settings and Workspace page shows its title and description with no tab bar", () => {
  setSettingsAdmin(true);
  setExperimentShown("slackAgent", true);
  for (const page of SETTINGS_PAGES) {
    const doc = new Window().document;
    doc.body.innerHTML = renderSettingsPage(page.id);
    expect(doc.querySelectorAll("nav").length).toBe(0);
    expect(doc.querySelector("h1")?.textContent).toBe(page.name);
    expect(doc.querySelector("h1 + p, h1 + .settings-body > p")?.textContent).toBe(
      page.description,
    );
  }
  setExperimentShown("slackAgent", false);
});

test("Overview is a Workspace page for admins while the Slack agent switch is on", () => {
  for (const admin of [true, false]) {
    setSettingsAdmin(admin);
    setExperimentShown("slackAgent", false);
    expect(shownSettingsPage({ view: "settings" })).toBe("account");
    expect(shownSettingsPage({ view: "workspace", page: "overview" })).toBe(
      admin ? "agents" : "account",
    );
    expect(renderSettingsPage("overview")).not.toContain("settings-overview");
    expect(settingsRedirect("/settings/overview")).toBe("/settings/account");
    expect(settingsRedirect("/workspace/overview")).toBe(
      admin ? "/workspace/agents" : "/settings/account",
    );
    expect(ownSettingsPages().map((page) => page.id)).not.toContain("overview");
    expect(workspacePages().map((page) => page.id)).not.toContain("overview");
    expect(searchSettings("overview")).toEqual([]);
    expect(searchSettings("more workspace settings")).toEqual([]);
    expect(
      render({ route: { view: "settings" }, phase: "ready", error: null, engineUrl: ENGINE }).title,
    ).toBe("Paws status · Your account");

    setExperimentShown("slackAgent", true);
    // Personal Settings lands on Your account with either switch state.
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
  setExperimentShown("slackAgent", false);
  setSettingsAdmin(true);
});

test("Slack agent is a Workspace page for admins only while the Slack agent switch is on", () => {
  for (const admin of [true, false]) {
    setSettingsAdmin(admin);
    setExperimentShown("slackAgent", false);
    expect(workspacePages().map((page) => page.id)).not.toContain("slack-agent");
    expect(searchSettings("slack agent").map((match) => match.id)).not.toContain("slack-agent");
    expect(renderSettingsPage("slack-agent")).not.toContain("slack-agent-settings");
    expect(settingsRedirect("/workspace/slack-agent")).toBe(
      admin ? "/workspace/agents" : "/settings/account",
    );
    expect(settingsRedirect("/settings/slack-agent")).toBe("/settings/account");

    setExperimentShown("slackAgent", true);
    expect(ownSettingsPages().map((page) => page.id)).not.toContain("slack-agent");
    expect(userSettingsPages().map((page) => page.id)).not.toContain("slack-agent");
    if (admin) {
      expect(workspacePages().filter((page) => page.id === "slack-agent")).toHaveLength(1);
      expect(shownSettingsPage({ view: "workspace", page: "slack-agent" })).toBe("slack-agent");
      expect(renderSettingsPage("slack-agent")).toContain('<div id="slack-agent-settings"></div>');
      expect(settingsRedirect("/workspace/slack-agent")).toBeNull();
      expect(settingsRedirect("/settings/slack-agent")).toBe("/workspace/slack-agent");
      expect(searchSettings("return to the runner")).toEqual([
        { id: "slack-agent", name: "Slack agent", section: "Return to the runner" },
      ]);
      expect(settingsSearchPath({ view: "settings" }, "slack agent")).toBe(
        "/workspace/slack-agent?q=slack%20agent",
      );
    } else {
      expect(shownSettingsPage({ view: "workspace", page: "slack-agent" })).toBe("account");
      expect(renderSettingsPage("slack-agent")).not.toContain("slack-agent-settings");
      expect(settingsRedirect("/workspace/slack-agent")).toBe("/settings/account");
      expect(searchSettings("slack agent").map((match) => match.id)).not.toContain("slack-agent");
    }
  }
  setExperimentShown("slackAgent", false);
  setSettingsAdmin(true);
});

test("a member can open Repositories and lands on Your account for admin pages", () => {
  setSettingsAdmin(false);
  expect(renderSettingsPage("repositories")).toContain('id="repositories-settings"');
  const account = USER_SETTINGS_PAGES.find((entry) => entry.id === "account")!;
  for (const page of WORKSPACE_PAGES.filter(
    (entry) =>
      !["agents", "repositories", "issue-vms", "splits", "experimental"].includes(entry.id),
  )) {
    const doc = new Window().document;
    doc.body.innerHTML = renderSettingsPage(page.id);
    expect(doc.querySelectorAll("nav").length).toBe(0);
    expect(doc.querySelector("h1")?.textContent).toBe(account.name);
    expect(doc.querySelector(".settings-body")?.innerHTML).toBe(
      `<p class="sub">${account.description}</p>`,
    );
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
  agents: ["claude"],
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
  agents: ["claude"],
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
    ["admin", "Your account", "Merging"],
    ["admin", "Merging", "Merging"],
    ["member", "Merging", "Your account"],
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
  expect(mergingHeading()).toBe("Your account");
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
    { method: "GET", path: "/api/settings/hooks" },
  ]);
  expect(root("brief-settings").textContent).toContain("Customized for this workspace");
  expect(root("brief-settings").querySelector("#brief-editor [data-brief='reset']")).not.toBeNull();
  requests = [];
  for (const button of ['[data-brief="save"]', '[data-skill="remove"]', '[data-hook="remove"]']) {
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
  await until(() => !!root("brief-settings").querySelector("#brief-editor"));
  const brief = root("brief-settings");
  expect(brief.textContent).toContain("Built-in default");
  expect(brief.querySelector<HTMLDetailsElement>("#brief-editor")!.open).toBe(false);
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
