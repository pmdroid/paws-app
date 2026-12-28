import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import {
  Activity,
  ArrowLeft,
  Bell,
  Bot,
  Box,
  ChevronRight,
  CircleUserRound,
  Clock3,
  Cpu,
  Database,
  FileText,
  FlaskConical,
  GitMerge,
  HardDrive,
  KeyRound,
  Link2,
  ListOrdered,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  Radio,
  Search,
  Timer,
  Users,
  Webhook,
} from "lucide-react";
import {
  openableSettingsPages,
  isUserSettingsPage,
  searchSettings,
  settingsAreEditable,
  settingsPagesVersion,
  subscribeSettingsPages,
  WORKSPACE_PAGES,
  type WorkspacePage,
} from "./settings-pages";
import { usePluginMatches } from "./plugin-search";
import { routePath } from "./route";
import { typing } from "./shortcuts";
import { workspaceGroups } from "./workspace-groups";

export const workspaceIcons = {
  integrations: Plug,
  webhooks: Webhook,
  members: Users,
  "required-accounts": KeyRound,
  audit: Clock3,
  helpers: Bot,
  brief: FileText,
  merging: GitMerge,
  limits: ListOrdered,
  "item-limits": Timer,
  "virtual-machines": Cpu,
  "runner-vms": HardDrive,
  storage: Database,
  telemetry: Radio,
  alerts: Bell,
  health: Activity,
  plugins: Box,
  experimental: FlaskConical,
};
const ownIcons = { account: CircleUserRound, "agent-accounts": Bot, connections: Link2 };
const path = (page: WorkspacePage) => routePath({ view: "workspace", page });
const directory = () =>
  settingsAreEditable() ? path("overview") : routePath({ view: "settings" });
const nameOf = (id: WorkspacePage) => WORKSPACE_PAGES.find((page) => page.id === id)!.name;
function groups(query: string) {
  const pages = new Set(
    (query.trim() ? searchSettings(query) : openableSettingsPages()).map((p) => p.id),
  );
  return workspaceGroups
    .map(([name, ids]) => ({ name, ids: ids.filter((id) => pages.has(id)) }))
    .filter((g) => g.ids.length);
}

export function WorkspaceNavigation({ page }: { page: WorkspacePage }) {
  const location = useLocation();
  const initial = new URLSearchParams(location.search).get("q") ?? "";
  const [query, setQuery] = useState(initial);
  const field = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLElement>(null);
  useSyncExternalStore(subscribeSettingsPages, settingsPagesVersion);
  const filtered = groups(query);
  const own = query.trim()
    ? searchSettings(query).flatMap(({ id, name }) =>
        isUserSettingsPage(id) ? [{ id, name }] : [],
      )
    : [];
  const plugins = usePluginMatches(query);
  useEffect(() => {
    setQuery(initial);
  }, [page, initial]);
  useEffect(() => {
    const list = root.current;
    const selected = list?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!list) return;
    const observer = new ResizeObserver(() => {
      list.scrollTop =
        selected && selected.offsetTop + selected.offsetHeight > list.clientHeight
          ? selected.offsetTop - 110
          : 0;
    });
    observer.observe(list);
    return () => observer.disconnect();
  }, [page, query]);
  useEffect(() => {
    const focus = (e: KeyboardEvent) => {
      if (
        e.key !== "/" ||
        e.defaultPrevented ||
        e.altKey ||
        e.metaKey ||
        e.ctrlKey ||
        typing(e.target) ||
        document.querySelector('[role="dialog"]') ||
        !field.current?.getClientRects().length
      )
        return;
      e.preventDefault();
      field.current.focus();
    };
    window.addEventListener("keydown", focus);
    return () => window.removeEventListener("keydown", focus);
  }, []);
  return (
    <aside ref={root} className="workspace-sections">
      <nav aria-label="Workspace settings">
        <Link className="ws-back" to={directory()}>
          <ArrowLeft />
          {settingsAreEditable() ? "Workspace overview" : "Settings"}
        </Link>
        <label className="ws-search">
          <Search />
          <input
            ref={field}
            aria-label="Find settings"
            type="search"
            placeholder="Find settings…"
            data-settings-search=""
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        {filtered.map(({ name, ids }) => (
          <section key={name}>
            <h3>{name}</h3>
            {ids.map((id) => {
              const Icon = workspaceIcons[id];
              return (
                <Link
                  key={id}
                  to={path(id) + (query ? "?q=" + encodeURIComponent(query) : "")}
                  aria-current={page === id ? "page" : undefined}
                >
                  <Icon />
                  {nameOf(id)}
                </Link>
              );
            })}
          </section>
        ))}
        {own.length > 0 && (
          <section>
            <h3>Your settings</h3>
            {own.map(({ id, name }) => {
              const Icon = ownIcons[id];
              return (
                <Link
                  key={id}
                  to={`${routePath({ view: "settings", page: id })}?q=${encodeURIComponent(query)}`}
                >
                  <Icon />
                  {name}
                </Link>
              );
            })}
          </section>
        )}
        {plugins.length > 0 && (
          <section>
            <h3>Plugins</h3>
            {plugins.map(({ id, label, section }) => (
              <Link
                key={id}
                to={`${routePath({ view: "workspace", page: "plugins", plugin: id })}?q=${encodeURIComponent(query)}`}
              >
                <Plug />
                {section ? `${label} · ${section}` : label}
              </Link>
            ))}
          </section>
        )}
        {!filtered.length && !own.length && !plugins.length && (
          <p role="status">No matching settings</p>
        )}
      </nav>
    </aside>
  );
}

export function WorkspaceTrail({
  page,
  folded,
  toggle,
}: {
  page: WorkspacePage;
  folded: boolean;
  toggle: () => void;
}) {
  const navigate = useNavigate();
  return (
    <div className="workspace-trail">
      <button
        type="button"
        aria-expanded={!folded}
        aria-label={folded ? "Show settings menu" : "Hide settings menu"}
        onClick={toggle}
      >
        {folded ? <PanelLeftOpen /> : <PanelLeftClose />}
      </button>
      <Link to={directory()}>{settingsAreEditable() ? "Workspace" : "Settings"}</Link>
      <ChevronRight />
      <span>{nameOf(page)}</span>
      <select
        aria-label="Choose workspace section"
        value={page}
        onChange={(e) => void navigate(path(e.target.value as WorkspacePage))}
      >
        {groups("").map(({ name, ids }) => (
          <optgroup key={name} label={name}>
            {ids.map((id) => (
              <option key={id} value={id}>
                {nameOf(id)}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
    </div>
  );
}
