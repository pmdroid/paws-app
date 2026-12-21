import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { setSettingsAdmin, userSettingsPages, workspacePages } from "./settings-pages";
import type { Route } from "./route";
import { Breadcrumb, Navigation, SidebarBrand, SidebarRunners } from "./shell";

afterEach(() => {
  setSettingsAdmin(false);
});

function sidebar(
  admin: boolean,
  path: string,
  route: Route = { view: "workspace", page: "merging" },
) {
  setSettingsAdmin(admin);
  const document = new Window().document;
  document.body.innerHTML = renderToStaticMarkup(
    <MemoryRouter initialEntries={[path]}>
      <Navigation route={route} counts={{}} />
    </MemoryRouter>,
  );
  return [...document.querySelectorAll("a")].map((link) => ({
    text: link.textContent,
    href: link.getAttribute("href"),
    current: link.getAttribute("aria-current"),
    group: link.closest("[aria-label]")?.getAttribute("aria-label"),
  }));
}

test("admins see Workspace under Manage below Runners, and Settings for everyone", () => {
  const links = sidebar(true, "/workspace/merging");
  const runners = links.findIndex((link) => link.text === "Runners");
  expect(links[runners + 1]).toEqual({
    text: "Workspace",
    href: "/workspace",
    current: null,
    group: "Manage",
  });
  expect(links.slice(runners + 2, runners + 2 + workspacePages().length)).toEqual(
    workspacePages().map((page) => ({
      text: page.name,
      href: `/workspace/${page.id}`,
      current: page.id === "merging" ? "page" : null,
      group: "Workspace pages",
    })),
  );
  expect(links.at(-1)).toMatchObject({ text: "Settings", href: "/settings", current: null });
});

test("members see Settings and no Workspace entry", () => {
  const links = sidebar(false, "/settings");
  expect(links.map((link) => link.text)).not.toContain("Workspace");
  expect(links.map((link) => link.text)).not.toContain("Project context");
  expect(links.find((link) => link.text === "Settings")).toMatchObject({ href: "/settings" });
});

test("the Workspace submenu is closed away from Workspace and opens on its first page", () => {
  const away = sidebar(true, "/runners", { view: "runners", id: null } as Route);
  expect(away.map((link) => link.group)).not.toContain("Workspace pages");
  expect(away.find((link) => link.text === "Workspace")?.href).toBe("/workspace");
  const first = sidebar(true, "/workspace", { view: "workspace" });
  expect(first.filter((link) => link.current === "page").map((link) => link.text)).toEqual([
    "Agents",
  ]);
});

test("members see no Workspace submenu on a workspace path", () => {
  const links = sidebar(false, "/workspace/merging");
  expect(links.map((link) => link.group)).not.toContain("Workspace pages");
});

test("admins and members see the Settings submenu on a Settings page, marking the current one", () => {
  for (const admin of [true, false]) {
    const links = sidebar(admin, "/settings/agent-accounts", {
      view: "settings",
      page: "agent-accounts",
    });
    const settings = links.findIndex((link) => link.text === "Settings");
    expect(links[settings]).toMatchObject({ href: "/settings", current: null });
    const own = userSettingsPages().map((page) => ({
      text: page.name,
      href: `/settings/${page.id}`,
      current: page.id === "agent-accounts" ? "page" : null,
      group: "Settings pages",
    }));
    const member = (
      [
        ["Agents", "agents"],
        ["Repositories", "repositories"],
        ["Item limits", "item-limits"],
        ["Issue VMs", "issue-vms"],
        ["Experimental", "experimental"],
      ] as const
    ).map(([text, id]) => ({
      text,
      href: `/workspace/${id}`,
      current: null,
      group: "Settings pages",
    }));
    expect(links.slice(settings + 1)).toEqual(admin ? own : [...own, ...member]);
  }
});

test("the Settings submenu is closed away from Settings and opens on its first page", () => {
  const away = sidebar(false, "/runners", { view: "runners", id: null } as Route);
  expect(away.map((link) => link.group)).not.toContain("Settings pages");
  const first = sidebar(false, "/settings", { view: "settings" });
  expect(first.filter((link) => link.current === "page").map((link) => link.text)).toEqual([
    "Your account",
  ]);
});

test("the breadcrumb names the settings page and keeps its ancestors for screen readers on narrow screens", () => {
  setSettingsAdmin(true);
  const document = new Window().document;
  document.body.innerHTML = renderToStaticMarkup(
    <MemoryRouter initialEntries={["/workspace/brief"]}>
      <Breadcrumb authenticated route={{ view: "workspace", page: "brief" }} detail={null} />
    </MemoryRouter>,
  );
  const crumb = document.querySelector("nav")!;
  expect(crumb.textContent).toBe("Workspace/Agent instructions");
  expect(crumb.querySelector("[aria-current=page]")?.textContent).toBe("Agent instructions");
  expect(crumb.querySelector("span")?.className).toContain("max-md:sr-only");
});

test("Overview appears once under Workspace and never under Settings", () => {
  const route: Route = { view: "workspace", page: "overview" };
  const admin = sidebar(true, "/workspace/overview", route);
  expect(admin.filter((link) => link.text === "Overview" && link.href !== "/")).toEqual([
    { text: "Overview", href: "/workspace/overview", current: "page", group: "Workspace pages" },
  ]);
  // The main work dashboard's Overview keeps its own entry.
  expect(admin.filter((link) => link.href === "/")).toMatchObject([
    { text: "Overview", group: "Work" },
  ]);
  const settings = sidebar(true, "/settings", { view: "settings" });
  expect(settings.filter((link) => link.group === "Settings pages").map((l) => l.text)).toEqual([
    "Your account",
    "Agent accounts",
  ]);
  expect(settings.find((link) => link.current === "page")?.text).toBe("Your account");
  const member = sidebar(false, "/settings", { view: "settings" });
  expect(member.map((link) => link.href)).not.toContain("/workspace/overview");
  expect(member.find((link) => link.current === "page")?.text).toBe("Your account");

  setSettingsAdmin(true);
  const document = new Window().document;
  document.body.innerHTML = renderToStaticMarkup(
    <MemoryRouter initialEntries={["/workspace/overview"]}>
      <Breadcrumb authenticated route={route} detail={null} />
    </MemoryRouter>,
  );
  expect(document.querySelector("nav")!.textContent).toBe("Workspace/Overview");
});

test("the sidebar names the workspace beside Paws once it is known", () => {
  const brand = (workspace: string | null) =>
    renderToStaticMarkup(
      <MemoryRouter>
        <SidebarBrand workspace={workspace} />
      </MemoryRouter>,
    ).replace(/<[^>]*>/g, "");
  expect(brand("Acme")).toContain("Paws · Acme");
  expect(brand(null)).toContain("Paws");
  expect(brand(null)).not.toContain("·");
});

test("the sidebar footer counts online runners and hides while that is unknown", () => {
  const line = (runners: { online: number; total: number } | null) =>
    renderToStaticMarkup(
      <MemoryRouter>
        <SidebarRunners runners={runners} />
      </MemoryRouter>,
    );
  expect(line(null)).toBe("");
  expect(line({ online: 2, total: 3 })).toContain("2 runners online");
  expect(line({ online: 1, total: 1 })).toContain("1 runner online");
  expect(line({ online: 0, total: 2 })).toContain("No runners online");
  expect(line({ online: 0, total: 2 })).not.toContain("data-online");
});
