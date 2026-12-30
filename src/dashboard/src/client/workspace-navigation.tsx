import { Fragment, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import {
  Activity,
  Briefcase,
  ArrowLeft,
  Bell,
  Bot,
  Boxes,
  ChevronRight,
  CircleUserRound,
  Clock3,
  Cpu,
  Database,
  FileText,
  FlaskConical,
  GitMerge,
  KeyRound,
  Link2,
  ListChecks,
  ClipboardList,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  Search,
  Timer,
  Users,
  Webhook,
} from "lucide-react";
import {
  openableSettingsPages,
  isUserSettingsPage,
  searchSettings,
  settingsPagesVersion,
  subscribeSettingsPages,
  WORKSPACE_PAGES,
  workspacePages,
  type WorkspacePage,
} from "./settings-pages";
import { usePluginMatches } from "./plugin-search";
import { routePath } from "./route";
import { typing } from "./shortcuts";
import { visiblePage } from "./navigation";
import { workspaceGroups, workspaceSection, workspaceLabel } from "./workspace-groups";

export const workspaceIcons = {
  onboarding: ListChecks,
  webhooks: Webhook,
  members: Users,
  "required-accounts": KeyRound,
  audit: Clock3,
  helpers: Bot,
  brief: FileText,
  merging: GitMerge,
  limits: ClipboardList,
  "item-limits": Timer,
  "virtual-machines": Cpu,
  storage: Database,
  alerts: Bell,
  health: Activity,
  plugins: Boxes,
  experimental: FlaskConical,
};
const ownIcons = {
  account: CircleUserRound,
  "agent-accounts": Bot,
  connections: Link2,
  "vm-costs": Cpu,
};
type Section = WorkspacePage | "projects";
const path = (page: Section) =>
  page === "projects"
    ? routePath({ view: "projects", id: null })
    : routePath({ view: "workspace", page });
const originalName = (id: WorkspacePage) => WORKSPACE_PAGES.find((page) => page.id === id)!.name;
const nameOf = (id: Section) =>
  id === "projects" ? "Projects" : workspaceLabel(id, originalName(id));
const activeSection = (id: Section) => (id === "projects" ? "projects" : workspaceSection(id));
function groups(query: string): { name: string; ids: Exclude<Section, "overview">[] }[] {
  const pages = new Set(
    (query.trim() ? searchSettings(query) : openableSettingsPages()).map((p) => p.id),
  );
  const list: { name: string; ids: Exclude<Section, "overview">[] }[] = workspaceGroups
    .map(([name, ids]) => ({
      name,
      ids: ids.filter((id) => pages.has(id) && (query.trim() || workspaceSection(id) === id)),
    }))
    .filter((g) => g.ids.length);
  if (
    visiblePage("projects") &&
    "projects timing quiet session limit".includes(query.trim().toLowerCase())
  )
    list.push({ name: "Projects", ids: ["projects"] });
  return list;
}

export function WorkspaceNavigation({ page }: { page: Section }) {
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
        <Link className="ws-back" to={path("overview")}>
          <ArrowLeft />
          Workspace settings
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
              const Icon = id === "projects" ? Briefcase : workspaceIcons[id];
              return (
                <Link
                  key={id}
                  to={path(id) + (query ? "?q=" + encodeURIComponent(query) : "")}
                  aria-current={(query ? page : activeSection(page)) === id ? "page" : undefined}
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
  plugin,
  folded,
  toggle,
}: {
  page: Section;
  plugin?: string | undefined;
  folded: boolean;
  toggle: () => void;
}) {
  const navigate = useNavigate();
  const section = activeSection(page);
  const params = new URLSearchParams(useLocation().search);
  const hooks =
    page === "brief" &&
    (params.get("tab") === "hooks" || params.get("q")?.toLowerCase().includes("hook"));
  const tabs = workspacePages().filter(
    (p) =>
      workspaceSection(p.id) === section &&
      openableSettingsPages().some((allowed) => allowed.id === p.id),
  );
  return (
    <>
      <div className="workspace-trail">
        <button
          type="button"
          aria-expanded={!folded}
          aria-label={folded ? "Show settings menu" : "Hide settings menu"}
          onClick={toggle}
        >
          {folded ? <PanelLeftOpen /> : <PanelLeftClose />}
        </button>
        <Link to={path("overview")}>Workspace</Link>
        <ChevronRight />
        {plugin ? (
          <>
            <Link to={path(section)}>{nameOf(section)}</Link>
            <ChevronRight />
            <span aria-current="page">{plugin}</span>
          </>
        ) : (
          <span>{nameOf(section)}</span>
        )}
        <select
          aria-label="Choose workspace section"
          value={section}
          onChange={(e) => void navigate(path(e.target.value as Section))}
        >
          <option value="overview">Workspace settings</option>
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
      {tabs.length > 1 && (
        <nav aria-label={nameOf(section)} className="inner-tabs workspace-tabs">
          {tabs.map((tab) =>
            tab.id === "brief" ? (
              <Fragment key={tab.id}>
                <Link
                  to={path("brief")}
                  aria-current={page === "brief" && !hooks ? "page" : undefined}
                  aria-controls={page === "brief" ? "brief-settings" : undefined}
                >
                  Agent brief
                </Link>
                <Link
                  to={path("brief") + "?tab=hooks"}
                  aria-current={hooks ? "page" : undefined}
                  aria-controls={page === "brief" ? "hook-settings" : undefined}
                >
                  Hooks
                </Link>
              </Fragment>
            ) : (
              <Link
                key={tab.id}
                to={path(tab.id)}
                aria-current={tab.id === page ? "page" : undefined}
              >
                {tab.name}
              </Link>
            ),
          )}
        </nav>
      )}
    </>
  );
}
