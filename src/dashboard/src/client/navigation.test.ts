import { fullStatusFixture, issueList, pageData } from "../../test/fixtures";
import { beforeEach, expect, test } from "bun:test";
import {
  renderSettingsPage,
  SETTINGS_PAGES,
  setSettingsAdmin,
  settingsPageRoute,
  WORKSPACE_PAGES,
} from "./settings-pages";
import { workspaceGroups } from "./workspace-groups";
import { shortcutFor } from "./shortcuts";
import { paletteItems } from "./command-palette";
import { loadPluginPages, pluginPageTitle } from "./plugin-page-links";
import { NAVIGATION, PAGES, pageTitle, visiblePage } from "./navigation";
import { matchRoute, parseRoute, routeHref, routeResource, routerBase, type Route } from "./route";
import { render } from "./render";

beforeEach(() => setSettingsAdmin(true));

const model = {
  phase: "ready" as const,
  issues: issueList(fullStatusFixture()),
  error: null,
  engineUrl: null,
};

test("sidebar exposes every page exactly once and all page links round-trip", () => {
  const views = NAVIGATION.flatMap((group) => [...group.views]);
  const linked = Object.keys(PAGES).filter(
    (view) =>
      !["settings", "workspace", "evidence", "question", "onboarding", "page"].includes(view),
  );
  expect(views).not.toContain("questions");
  expect(new Set(views).size).toBe(linked.length);
  expect(views.length).toBe(linked.length);
  for (const view of views) {
    const route = { view, id: null } as Route;
    expect(parseRoute(routeHref(route)).view).toBe(view);
  }
  for (const page of SETTINGS_PAGES) {
    const route = settingsPageRoute(page.id);
    expect(parseRoute(routeHref(route))).toEqual(route);
    const result = render({ ...model, route });
    expect(result.content).toContain(
      '<h1 class="sr-only">' + page.name.replaceAll("&", "&amp;") + "</h1>",
    );
    expect(result.content).not.toContain("settings-navigation");
    expect(result.title).toContain(page.name);
  }
});

test("the workspace menu groups its pages by person, work and machines", () => {
  const names = (id: string) => WORKSPACE_PAGES.find((page) => page.id === id)!.name;
  expect(workspaceGroups.map(([group, ids]) => [group, ids.map(names)])).toEqual([
    [
      "Services and access",
      ["Onboarding", "Webhooks", "Members", "Accounts & payment", "Audit history"],
    ],
    [
      "Work",
      ["Queue and limits", "Item limits", "Merging", "Agent instructions", "Background helpers"],
    ],
    ["System", ["Virtual machines", "Plugins", "Storage", "Alerts", "Health", "Experimental"]],
  ]);
  expect(workspaceGroups.flatMap(([, ids]) => ids).length).toBe(WORKSPACE_PAGES.length - 1);
});

test("the settings have 21 pages, and a plugin has none of its own there", () => {
  expect(SETTINGS_PAGES.map((page) => page.name).sort()).toEqual([
    "Account",
    "Accounts & payment",
    "Agent accounts",
    "Agent instructions",
    "Alerts",
    "Audit history",
    "Background helpers",
    "Connections",
    "Experimental",
    "Health",
    "Item limits",
    "Members",
    "Merging",
    "Onboarding",
    "Overview",
    "Plugins",
    "Queue and limits",
    "Storage",
    "VM costs",
    "Virtual machines",
    "Webhooks",
  ]);
});

test("Health shows the prerequisites above the measurements", () => {
  const html = renderSettingsPage("health");
  expect(html).toContain('<h1 class="sr-only">Health</h1>');
  expect(html.indexOf("doctor-checks")).toBeLessThan(html.indexOf("performance-settings"));
  expect(renderSettingsPage("plugins")).not.toContain("doctor-checks");
});

test("empty pages retain their own heading and empty state", () => {
  const snapshot = {
    ...fullStatusFixture(),
    items: [],
    runs: [],
    questions: [],
    verdicts: [],
    mergeQueue: [],
  };
  for (const view of ["overview", "issues"] as const) {
    const html = render({
      ...model,
      issues: issueList(snapshot),
      route: { view, id: null },
    }).content;
    expect(html.match(/<h1\b/g)).toHaveLength(1);
    if (view === "issues") {
      expect(html).toContain("<h1>Issues</h1>");
      expect(html).toContain("No issues yet");
      expect(html).not.toContain("Linear.");
      expect(html).not.toContain('class="issue-grid"');
    } else {
      expect(html).toContain(`<h1 class="sr-only">${PAGES[view].title}</h1>`);
      expect(html).toContain('class="empty"');
    }
  }
});

test("invalid detail routes do not silently show a different result", () => {
  const html = render({ ...model, route: { view: "issues", id: "missing" } }).content;
  expect(html).toContain("not found");
  expect(html).toContain("data-route-picker");
});

test("issues list offers state filters and a simple item list", () => {
  const list = render({ ...model, route: { view: "issues", id: null } }).content;
  expect(list).toContain('data-issue-filter="all"');
  expect(list).toContain('data-issue-filter="active"');
  expect(list).toContain('data-issue-filter="needs"');
  expect(list).toContain('data-issue-filter="done"');
  expect(list).toContain("data-issue-state=");
  expect(list).not.toContain("data-view-tabs");
  const detail = render({
    ...model,
    ...pageData(fullStatusFixture(), { view: "issues", id: "ENG-104" }),
  }).content;
  expect(detail).toContain('<a href="/issues">Issues</a>');
  expect(detail).not.toContain("Linear agent session");
});

test("path routes keep the engine base and only claim dashboard pages", () => {
  expect(routerBase("/dashboard")).toBe("/dashboard");
  expect(routerBase("/dashboard/runs/r-1")).toBe("/dashboard");
  expect(routerBase("/dashboards")).toBe("");
  expect(routerBase("/status/runs/r-1")).toBe("");
  expect(routerBase("/runs/r-1")).toBe("");
  expect(routeHref({ view: "question", id: "q/1" })).toBe("/questions/q%2F1");
  expect(parseRoute("/questions/q%2F1")).toEqual({ view: "question", id: "q/1" });
  expect(parseRoute("/settings/account")).toEqual({ view: "settings", page: "account" });
  expect(matchRoute("/auth/linear")).toBeNull();
  expect(matchRoute("/api/status")).toBeNull();
  expect(matchRoute("/assets/app.js")).toBeNull();
  expect(parseRoute("/unknown")).toEqual({ view: "overview" });
});

test("a plugin page has an address, a title and a palette entry only while the server lists it", async () => {
  const route = { view: "page", plugin: "incidents" } as const;
  expect(routeHref(route)).toBe("/pages/incidents");
  expect(matchRoute("/pages/incidents")).toEqual(route);
  expect(matchRoute("/pages")).toBeNull();
  const found = () =>
    paletteItems("Inci").flatMap(({ title, path, group }) =>
      group === "Pages" ? [[title, path]] : [],
    );
  const realFetch = globalThis.fetch;
  const { signal } = new AbortController();
  let pages = [{ plugin: "incidents", title: "Incidents", icon: "bell" }];
  globalThis.fetch = (async () => Response.json({ pages })) as unknown as typeof fetch;
  try {
    expect(found()).toEqual([]);
    await loadPluginPages(true, signal);
    expect(found()).toEqual([["Incidents", "/pages/incidents"]]);
    expect(pluginPageTitle("incidents")).toBe("Incidents");
    pages = [];
    await loadPluginPages(true, signal);
    expect(found()).toEqual([]);
  } finally {
    globalThis.fetch = realFetch;
    await loadPluginPages(false, signal);
  }
});

test("the Findings page of Paws goes from the menu when the plugin has one", async () => {
  const realFetch = globalThis.fetch;
  const { signal } = new AbortController();
  const pages = [{ plugin: "findings", title: "Findings", icon: "search" }];
  globalThis.fetch = (async () => Response.json({ pages })) as unknown as typeof fetch;
  const paths = () => paletteItems("Findings").map(({ path }) => path);
  try {
    expect(paths()).toContain("/findings");
    await loadPluginPages(true, signal);
    expect(visiblePage("findings")).toBe(false);
    expect(paths()).toContain("/pages/findings");
    expect(paths()).not.toContain("/findings");
  } finally {
    globalThis.fetch = realFetch;
    await loadPluginPages(false, signal);
  }
  expect(visiblePage("findings")).toBe(true);
});

test("the Conversations page is gone", () => {
  expect(Object.keys(PAGES)).not.toContain("sessions");
  expect(NAVIGATION.flatMap((group) => [...group.views])).not.toContain("sessions");
  expect(Object.values(PAGES).map((page) => page.title)).not.toContain("Conversations");
  expect(matchRoute("/sessions/unknown")).toBeNull();
});

test("a question has a link of its own without a Questions page", () => {
  expect(Object.keys(PAGES)).not.toContain("questions");
  expect(matchRoute("/questions")).toBeNull();
  expect(matchRoute("/questions/Q-41/extra")).toBeNull();
});

test("every work page reads its own resource", () => {
  expect(routeResource({ view: "evidence", id: null })).toBe("evidenceGallery");
  expect(routeResource({ view: "evidence", id: "01JA0000000000000000000001" })).toBe("evidence");
  expect(routeResource({ view: "approvals", id: null })).toBe("approvals");
  expect(routeResource({ view: "approvals", id: "Q-1" })).toBe("approval");
  expect(routeResource({ view: "mergeQueue" })).toBe("mergeQueue");
  expect(routeResource({ view: "issues", id: null })).toBe("issues");
  expect(routeResource({ view: "issues", id: "ENG-101" })).toBe("issue");
  expect(routeResource({ view: "overview" })).toBe("overview");
  expect(routeResource({ view: "settings" })).toBeNull();
  expect(routeResource({ view: "findings" })).toBeNull();
  expect(routeResource({ view: "runners", id: null })).toBeNull();
  expect(routeResource({ view: "question", id: "Q-1" })).toBeNull();
});

test("changing roles updates fleet navigation, keyboard shortcuts and cost labels", () => {
  const runners = () => paletteItems("Runners").some((item) => item.path === "/runners");
  expect(runners()).toBe(true);
  expect(shortcutFor("g r")).toEqual({ view: "runners", id: null });
  expect(pageTitle("costs")).toBe("Workspace costs");
  setSettingsAdmin(false);
  expect(runners()).toBe(false);
  expect(visiblePage("runners")).toBe(false);
  expect(shortcutFor("g r")).toBeNull();
  expect(pageTitle("costs")).toBe("My costs");
});
