import { useEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router";
import { usePluginMatches } from "./plugin-search";
import { routePath, type Route } from "./route";
import {
  searchSettings,
  settingsPageRoute,
  settingsQuery,
  settingsSearchPath,
  shownSettingsPage,
  type SettingsPage,
} from "./settings-pages";
import { typing } from "./shortcuts";
import { FilterField } from "./ui/design";
import { openEnclosingDetails } from "./theme";
import { SidebarMenu, SidebarMenuLink } from "./ui/sidebar";

let refocus = false;

export function SettingsSubmenu({
  label,
  pages,
  route,
  onNavigate,
}: {
  label: string;
  pages: readonly { id: SettingsPage; name: string }[];
  route: Route;
  onNavigate?: () => void;
}) {
  const { search } = useLocation();
  const navigate = useNavigate();
  const field = useRef<HTMLInputElement>(null);
  const query = settingsQuery(search);
  const matches = query.trim() === "" ? null : searchSettings(query);
  const shown = matches ? pages.filter((page) => matches.some((m) => m.id === page.id)) : pages;
  // Why: Only the menu that lists the Plugins page also finds a plugin's own page.
  const plugins = usePluginMatches(pages.some(({ id }) => id === "plugins") ? query : "");
  const suffix = query === "" ? "" : `?q=${encodeURIComponent(query)}`;

  useEffect(() => {
    if (!refocus) return;
    refocus = false;
    field.current?.focus();
  }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
      if (
        typing(event.target) ||
        document.querySelector('[role="dialog"]') ||
        !field.current?.getClientRects().length
      )
        return;
      event.preventDefault();
      field.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className="ds-subnav">
      <FilterField
        ref={field}
        label="Search settings"
        autoComplete="off"
        spellCheck={false}
        value={query}
        data-settings-search=""
        onChange={(event) => {
          const next = settingsSearchPath(route, event.target.value);
          refocus = !next.startsWith(`/${route.view}`);
          void navigate(next, { replace: true });
        }}
      />
      {matches?.length === 0 && !plugins.length ? (
        <p role="status" className="px-2 py-1.5 text-muted-foreground">
          No settings match this search.
        </p>
      ) : (
        <SidebarMenu aria-label={label} className="gap-0.5">
          {shown.map((page) => (
            <li key={page.id}>
              <SidebarMenuLink
                to={`${routePath(settingsPageRoute(page.id))}${suffix}`}
                active={shownSettingsPage(route) === page.id}
                onClick={onNavigate}
              >
                {page.name}
              </SidebarMenuLink>
            </li>
          ))}
          {plugins.map(({ id, label: name, section }) => (
            <li key={id}>
              <SidebarMenuLink
                to={`${routePath({ view: "workspace", page: "plugins", plugin: id })}${suffix}`}
                active={route.view === "workspace" && route.plugin === id}
                onClick={onNavigate}
              >
                {section ? `${name} · ${section}` : name}
              </SidebarMenuLink>
            </li>
          ))}
        </SidebarMenu>
      )}
    </div>
  );
}

let scrolled = "";
let watcher: MutationObserver | null = null;

export function scrollToSettingsMatch(root: HTMLElement | null, key: string, query: string): void {
  watcher?.disconnect();
  watcher = null;
  const needle = query.trim().toLowerCase();
  if (!root || needle === "" || scrolled === key) return;
  const reveal = () => {
    const matches = [
      ...root.querySelectorAll<HTMLElement>("h2, h3, legend, summary, label"),
    ].filter((element) => (element.textContent ?? "").toLowerCase().includes(needle));
    const found = matches.find((element) => {
      if (
        element.tagName === "SUMMARY" &&
        matches.some((other) => other !== element && element.parentElement?.contains(other))
      )
        return false;
      const panel = element.closest<HTMLElement>("[data-vm-panel], #test-vm");
      if (panel?.hidden)
        root.querySelector<HTMLButtonElement>(`[data-vm-tab="${panel.id}"]`)?.click();
      const opened = openEnclosingDetails(element);
      if (element.getClientRects().length > 0) return true;
      for (const details of opened) details.open = false;
      return false;
    });
    if (!found) return false;
    scrolled = key;
    watcher?.disconnect();
    watcher = null;
    found.scrollIntoView({ block: "center" });
    return true;
  };
  watcher = new MutationObserver(reveal);
  watcher.observe(root, { childList: true, subtree: true });
  requestAnimationFrame(reveal);
}
