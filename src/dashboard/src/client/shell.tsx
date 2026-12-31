import { showsBacklog, showsBoard } from "./board-view";
import { WorkspaceNavigation, WorkspaceTrail } from "./workspace-navigation";
import { AGENT_ACCOUNT_SHORTCUTS, agentAccountShortcut } from "./agent-account-shortcuts";
import type { ViewStatus } from "./issue-tracker";
import { loadBudget } from "./costs-settings";
import { costSums, fetchCosts, money } from "./costs";
import { journalCaught } from "../journal";
import { memo, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import {
  createBrowserRouter,
  Link,
  RouterProvider,
  useLocation,
  type DataRouter,
} from "react-router";
import {
  ChevronsLeft,
  ChevronRight,
  Copy,
  Layers,
  Inbox,
  Info,
  CircleAlert,
  CircleCheck,
  CircleCheckBig,
  Server,
  Menu,
  GitMerge,
  TriangleAlert,
  Settings,
  Building2,
  Book,
  CircleDollarSign,
  Columns3,
  List,
  FolderGit2,
  Briefcase,
  Stamp,
  Workflow,
} from "lucide-react";
import { parseRoute, routePath, routerBase, type Route } from "./route";
import { NAVIGATION, pageTitle, visiblePage } from "./navigation";
import {
  loadPluginPages,
  pluginPageLinks,
  pluginPageTitle,
  PLUGIN_PAGE_ICONS,
  subscribePluginPages,
} from "./plugin-page-links";
import {
  isWorkspacePage,
  userSettingsPages,
  settingsAreEditable,
  SIGN_IN_SERVICE,
  SETTINGS_PAGES,
  settingsPagesVersion,
  shownSettingsPage,
  subscribeSettingsPages,
  workspacePages,
} from "./settings-pages";
import type { RunnerPresence } from "./runner-presence";
import { AppearanceControl, initializeAppearance } from "./appearance";
import { CommandPalette, shortcutLabel } from "./command-palette";
import {
  createShortcuts,
  ISSUE_LIST_SHORTCUTS,
  ISSUE_SHORTCUTS,
  OVERVIEW_ROW_SHORTCUTS,
  PAGE_SHORTCUTS,
  typing,
} from "./shortcuts";
import { KeyboardFooter } from "./ui/design";
import type { IssueViewToggle } from "./issue-layout";
import { Button } from "./ui/button";
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from "./ui/sheet";
import {
  Sidebar,
  SidebarHeader,
  SidebarContent,
  SidebarGroup,
  SidebarMenu,
  SidebarMenuLink,
} from "./ui/sidebar";
import { localWorkspace, workspaceReader, hasProjects } from "./workspace-identity";
import { SidebarFlyoutItem } from "./sidebar-flyout";
import { SettingsSubmenu } from "./settings-search";

const NEEDS_PEOPLE: readonly Route["view"][] = ["issues", "approvals", "workflows"];
const ICONS = {
  overview: Inbox,
  issues: CircleCheckBig,
  workflows: Workflow,
  approvals: Stamp,
  mergeQueue: GitMerge,
  runners: Server,
  notebooks: Book,
  costs: CircleDollarSign,
  repositories: FolderGit2,
  projects: Briefcase,
};
function WorkspaceEditStatus({ section }: { section: string }) {
  const [state, show] = useState("idle");
  const [label, setLabel] = useState("");
  const [detail, setDetail] = useState("");
  const [tone, setTone] = useState<"ok" | "warn" | "mute">("ok");
  useEffect(() => {
    const root = document.querySelector("#page-content");
    if (!root) return;
    const read = () => {
      const problem = [...root.querySelectorAll<HTMLElement>('[role="alert"]')].some(
        (e) => e.getClientRects().length && e.textContent?.trim(),
      );
      const status = [...root.querySelectorAll<HTMLElement>("[data-workspace-status]")].find(
        (el) => el.getClientRects().length,
      );
      const level = status?.dataset.workspaceTone;
      setTone(level === "mute" || level === "warn" ? level : "ok");
      setLabel(status?.dataset.workspaceStatus ?? "");
      setDetail(status?.dataset.workspaceDetail ?? "");
      show(
        problem
          ? "error"
          : root.querySelector("[data-unsaved]")
            ? "dirty"
            : root.querySelector("#workspace-save [data-save-bar]")
              ? "saved"
              : "idle",
      );
    };
    read();
    const observer = new MutationObserver(read);
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        "data-unsaved",
        "hidden",
        "data-workspace-status",
        "data-workspace-detail",
        "data-workspace-tone",
      ],
    });
    return () => observer.disconnect();
  }, [section]);
  if (state === "error") return <PageStatus tone="warn" label="Needs attention" detail={section} />;
  if (state === "dirty") return <PageStatus tone="warn" label="Unsaved changes" detail={section} />;
  if (label) return <PageStatus tone={tone} label={label} detail={detail} />;
  if (state === "saved") return <PageStatus tone="ok" label="All changes saved" detail={section} />;
  return (
    <PageStatus tone="mute" label={localWorkspace() ? "Local owner" : "Admin"} detail={section} />
  );
}

function PageStatus({ tone, label, detail, href }: ViewStatus) {
  const Icon =
    tone === "ok"
      ? CircleCheck
      : tone === "warn"
        ? TriangleAlert
        : tone === "bad"
          ? CircleAlert
          : Info;
  return (
    <div className="view-status" role="status" aria-atomic="true">
      <span className={"flag " + tone}>
        <Icon size={14} aria-hidden="true" />
        {label}
      </span>
      {detail &&
        (href ? (
          <a className="status-detail" href={href}>
            <span>{detail}</span>
            <ChevronRight size={13} />
          </a>
        ) : (
          <span className="status-detail">{detail}</span>
        ))}
    </div>
  );
}
function MonthlySpend() {
  const [label, setLabel] = useState("Loading costs…");
  const admin = settingsAreEditable();
  const [budget, setBudget] = useState<number | null>();
  const [spent, setSpent] = useState(0);
  const today = new Date().toISOString().slice(0, 10);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    if (admin)
      void loadBudget(signal)
        .then(({ monthlyUsd }) => {
          if (!signal.aborted) setBudget(monthlyUsd);
        })
        .catch((error: unknown) => {
          if (!signal.aborted) journalCaught(error, "costs.budget", null);
        });
    void fetchCosts(
      new URLSearchParams({
        group: "day",
        from: today.slice(0, 8) + "01",
        to: today,
        billing: "paid",
      }),
      signal,
    )
      .then(({ total }) => {
        if (signal.aborted) return;
        const sums = costSums(total);
        setSpent((sums["USD"] ?? 0) / 1_000_000);
        setLabel(
          Object.entries(sums)
            .map(([currency, value]) => money(value, currency))
            .join(" / ") + " paid this month",
        );
      })
      .catch((error: unknown) => {
        if (signal.aborted) return;
        journalCaught(error, "costs.monthly", null);
        setLabel("Monthly spend unavailable");
      });
    return () => controller.abort();
  }, [today, admin]);
  const over = admin && budget != null && spent >= budget;
  return (
    <PageStatus
      label={label}
      tone={over ? "warn" : "accent"}
      detail={
        !admin
          ? "Your usage"
          : budget === undefined
            ? ""
            : budget === null
              ? "No budget set"
              : "$" + budget.toLocaleString("en-US") + " monthly budget"
      }
    />
  );
}

const ControllerRegions = memo(function ControllerRegions() {
  return (
    <>
      <div id="top" />
      <div id="banner" />
      <section id="issue-start" hidden aria-label="Start from an issue" />
      <section id="new-work" hidden aria-label="New work" />
      <main id="content" tabIndex={-1} className="min-w-0 space-y-8 focus:outline-none">
        <div id="page-content" />
        <section id="workspace-access" hidden aria-label="Workspace settings" />
      </main>
    </>
  );
});

const SETTINGS_SHORTCUTS = [
  ["/", "search settings"],
  ["⌘S", "save"],
  ["esc", "discard"],
] as const;

const SETTINGS_OVERVIEW_SHORTCUTS = [
  ["j k", "move"],
  ["↵", "open"],
  SETTINGS_SHORTCUTS[0],
] as const;

const KBD = "rounded border border-border px-1";

function ShortcutsHelp({
  open,
  onOpenChange,
  overview,
  issues,
  issueDetail,
  settings,
  agentAccounts,
  settingsOverview,
}: {
  overview: boolean;
  settingsOverview: boolean;
  open: boolean;
  agentAccounts: boolean;
  onOpenChange(next: boolean): void;
  issues: boolean;
  issueDetail: boolean;
  settings: boolean;
}) {
  const rows = [
    ...(overview ? OVERVIEW_ROW_SHORTCUTS : []),
    ...(issueDetail ? ISSUE_SHORTCUTS : []),
    ...(issues ? ISSUE_LIST_SHORTCUTS.slice(0, 4) : []),
    ...(agentAccounts ? AGENT_ACCOUNT_SHORTCUTS : []),
    ...(settingsOverview ? SETTINGS_OVERVIEW_SHORTCUTS.slice(0, 2) : []),
    ...PAGE_SHORTCUTS.filter((s) => visiblePage(s.route.view)).map((shortcut) => [
      shortcut.keys,
      shortcut.label,
    ]),
    [shortcutLabel(), "Jump to…"],
    ...(settings ? SETTINGS_SHORTCUTS : []),
    ["?", "Keyboard shortcuts"],
  ];
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="p-5">
        <SheetTitle className="pr-10">Keyboard shortcuts</SheetTitle>
        <SheetDescription className="sr-only">
          Keys that move between dashboard pages
        </SheetDescription>
        <dl className="grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-2 font-mono text-xs">
          {rows.map(([keys, label]) => (
            <div key={keys} className="contents">
              <dt>
                <kbd className={KBD}>{keys}</kbd>
              </dt>
              <dd className="text-muted-foreground">{label}</dd>
            </div>
          ))}
        </dl>
      </SheetContent>
    </Sheet>
  );
}

export function SidebarBrand({ workspace }: { workspace: string | null }) {
  return (
    <Link
      to="/"
      className="flex min-w-0 items-center gap-2"
      title={workspace ? `Paws · ${workspace}` : "Paws"}
    >
      <span aria-hidden="true" className="ds-brand">
        P
      </span>
      <span className="truncate font-semibold">{workspace ? `Paws · ${workspace}` : "Paws"}</span>
    </Link>
  );
}

export function SidebarRunners({ runners }: { runners: RunnerPresence | null }) {
  if (runners === null) return null;
  const { online } = runners;
  return (
    <p className="ds-sidebar-foot">
      <span aria-hidden="true" className="ds-dot" data-online={online > 0 || undefined} />
      {online === 0
        ? "No runners online"
        : `${online} ${online === 1 ? "runner" : "runners"} online`}
    </p>
  );
}

export type NavigationCounts = Partial<Record<Route["view"], number>>;

export function Navigation({
  route,
  counts,
  onNavigate,
  flyout = false,
}: {
  route: Route;
  counts: NavigationCounts;
  onNavigate?: () => void;
  flyout?: boolean;
}) {
  useSyncExternalStore(subscribeSettingsPages, settingsPagesVersion);
  const pages = workspacePages();
  const pluginPages = useSyncExternalStore(subscribePluginPages, pluginPageLinks);
  return (
    <nav aria-label="Main navigation" className="ds-nav">
      {NAVIGATION.map((group) => (
        <SidebarGroup key={group.label} aria-label={group.label}>
          <h2 className="ds-nav-heading">{group.label}</h2>
          <SidebarMenu>
            {group.views.map((view) => {
              if (!visiblePage(view)) return null;
              const Icon = ICONS[view];
              const count = counts[view] ?? 0;
              return (
                <li
                  key={view}
                  data-secondary={
                    ((view === "notebooks" || view === "mergeQueue") && route.view !== view) ||
                    undefined
                  }
                >
                  <SidebarMenuLink
                    title={pageTitle(view)}
                    to={routePath({ view, id: null } as Route)}
                    active={
                      route.view === view || (view === "workflows" && route.view === "workflowRun")
                    }
                    onClick={onNavigate}
                  >
                    <Icon className="size-4 shrink-0" aria-hidden="true" />
                    <span>{pageTitle(view)}</span>
                    {count > 0 && (
                      <span
                        className="ds-nav-count"
                        data-attention={NEEDS_PEOPLE.includes(view) || undefined}
                        aria-label={`${count} waiting`}
                      >
                        {count}
                      </span>
                    )}
                  </SidebarMenuLink>
                </li>
              );
            })}
          </SidebarMenu>
        </SidebarGroup>
      ))}
      {pluginPages.length > 0 && (
        <SidebarGroup aria-label="Plugins">
          <h2 className="ds-nav-heading">Plugins</h2>
          <SidebarMenu>
            {pluginPages.map(({ plugin, title, icon }) => {
              const Icon = PLUGIN_PAGE_ICONS[icon];
              return (
                <li key={plugin}>
                  <SidebarMenuLink
                    title={title}
                    to={routePath({ view: "page", plugin })}
                    active={route.view === "page" && route.plugin === plugin}
                    onClick={onNavigate}
                  >
                    <Icon className="size-4 shrink-0" aria-hidden="true" />
                    <span>{title}</span>
                  </SidebarMenuLink>
                </li>
              );
            })}
          </SidebarMenu>
        </SidebarGroup>
      )}
      <SidebarGroup aria-label="Settings">
        <SidebarMenu>
          {settingsAreEditable() && (
            <SidebarFlyoutItem
              to={routePath({ view: "workspace", page: "overview" })}
              active={route.view === "workspace"}
              flyout={flyout}
              label="Workspace pages"
              pages={pages}
              onNavigate={onNavigate}
              submenu={
                flyout ? null : (
                  <SettingsSubmenu
                    label="Workspace pages"
                    pages={pages}
                    route={route}
                    onNavigate={onNavigate}
                  />
                )
              }
            >
              <Building2 className="size-4 shrink-0" aria-hidden="true" />
              <span>{pageTitle("workspace")}</span>
            </SidebarFlyoutItem>
          )}
          <SidebarFlyoutItem
            to={routePath({ view: "settings" })}
            active={route.view === "settings"}
            flyout={flyout}
            label="Settings pages"
            pages={userSettingsPages()}
            onNavigate={onNavigate}
            submenu={
              flyout ? null : (
                <SettingsSubmenu
                  label="Settings pages"
                  pages={userSettingsPages()}
                  route={route}
                  onNavigate={onNavigate}
                />
              )
            }
          >
            <Settings className="size-4 shrink-0" aria-hidden="true" />
            <span>My settings</span>
          </SidebarFlyoutItem>
        </SidebarMenu>
      </SidebarGroup>
    </nav>
  );
}

interface PageDetail {
  issueId: string | null;
  entityId: string;
  view?: IssueViewToggle;
  status?: ViewStatus;
}

function IssueViewButton({ view }: { view: IssueViewToggle }) {
  return (
    <Button
      type="button"
      variant="neutral"
      size="compact"
      className="shrink-0 px-2.5"
      id="issue-view-toggle"
      title={view.label}
      aria-label={view.label}
      data-action={view.action}
      {...(view.action === "issue-mode"
        ? { "data-mode": view.value }
        : { "data-full": view.value })}
    >
      <Layers size={14} aria-hidden="true" />
      <span>{view.label}</span>
    </Button>
  );
}

export function Breadcrumb({
  authenticated,
  route,
  detail: shown,
}: {
  authenticated: boolean;
  route: Route;
  detail: PageDetail | null;
}) {
  useSyncExternalStore(subscribePluginPages, pluginPageLinks);
  const settingsPage = shownSettingsPage(route);
  const detail = settingsPage
    ? { issueId: null, entityId: SETTINGS_PAGES.find((page) => page.id === settingsPage)!.name }
    : shown;
  const current = "truncate text-foreground font-medium";
  const ancestor = "shrink-0 hover:text-foreground max-md:sr-only max-md:focus-visible:not-sr-only";
  const slash = (
    <span aria-hidden="true" className="max-md:hidden">
      /
    </span>
  );
  const title =
    settingsPage === "onboarding"
      ? "Onboarding"
      : route.view === "workspace"
        ? "Workspace"
        : route.view === "page"
          ? pluginPageTitle(route.plugin)
          : pageTitle(route.view);
  if (authenticated && route.view !== "question")
    return (
      <nav
        aria-label="Breadcrumb"
        className="flex min-w-0 items-center gap-x-2 whitespace-nowrap ds-crumbs ds-issue-crumbs"
      >
        <Link to="/" className="workspace-home" aria-label="Paws overview">
          <span className="ds-brand" aria-hidden="true">
            P
          </span>
          <b>Paws</b>
        </Link>
        <span aria-hidden="true" className="ds-crumb-sep">
          /
        </span>
        {route.view === "repositories" && route.id ? (
          <>
            <Link to={routePath({ view: "repositories", id: null })}>Repositories</Link>
            <span aria-hidden="true" className="ds-crumb-sep">
              /
            </span>
            <code className="truncate" aria-current="page">
              {route.id.startsWith("_local/") ? "Local folder" : route.id}
            </code>
          </>
        ) : route.view === "approvals" && route.id ? (
          <>
            <Link to={routePath({ view: "approvals", id: null })}>{title}</Link>
            <span aria-hidden="true" className="ds-crumb-sep">
              /
            </span>
            <span className="truncate" aria-current="page">
              {detail?.entityId ?? "Request"}
            </span>
          </>
        ) : route.view === "workflowRun" ? (
          <>
            <Link to={routePath({ view: "workflows" })}>{title}</Link>
            <span aria-hidden="true" className="ds-crumb-sep">
              /
            </span>
            <span aria-current="page">Run</span>
          </>
        ) : detail && route.view === "issues" ? (
          <>
            <Link to={routePath({ view: "issues", id: null })} className="ds-crumb shrink-0">
              {title}
            </Link>
            <span aria-hidden="true" className="ds-crumb-sep">
              /
            </span>
            <button
              type="button"
              className="issue-key truncate"
              aria-label={"Copy issue ID " + detail.entityId}
              title="Copy issue ID"
              data-copy-issue={detail.entityId}
            >
              <code aria-current="page">{detail.entityId}</code>
              <Copy aria-hidden="true" size={13} />
            </button>
          </>
        ) : (
          <span aria-current="page">{title}</span>
        )}
      </nav>
    );
  return (
    <nav
      aria-label="Breadcrumb"
      className="flex min-w-0 items-center gap-x-2 whitespace-nowrap ds-crumbs"
    >
      {!authenticated && <span className={current}>Paws</span>}
      {authenticated && (
        <>
          {route.view === "repositories" && route.id ? (
            <>
              <Link to={routePath({ view: "repositories", id: null })}>Repositories</Link>
              <span aria-hidden="true" className="ds-crumb-sep">
                /
              </span>
              <code className="truncate" aria-current="page">
                {route.id.startsWith("_local/") ? "Local folder" : route.id}
              </code>
            </>
          ) : detail && route.view === "issues" ? (
            <Link to={routePath({ view: route.view, id: null })} className={ancestor}>
              {title}
            </Link>
          ) : (
            <span
              className={detail ? "shrink-0 max-md:sr-only" : current}
              aria-current={detail ? undefined : "page"}
            >
              {title}
            </span>
          )}
          {detail && (
            <>
              {slash}
              {detail.issueId && (
                <>
                  <Link
                    to={routePath({ view: "issues", id: detail.issueId })}
                    className="shrink-0 font-mono hover:text-foreground"
                  >
                    {detail.issueId}
                  </Link>
                  <span aria-hidden="true">/</span>
                </>
              )}
              <span className={current} aria-current="page">
                {detail.entityId}
              </span>
            </>
          )}
        </>
      )}
    </nav>
  );
}

export function mountShell(onPageKey?: (key: string) => boolean): {
  router: DataRouter;
  setAuthenticated(value: boolean, workspace: string | null): void;
  setRunners(value: RunnerPresence | null): void;
  setBreadcrumb(value: PageDetail | null): void;
  setCounts(value: NavigationCounts): void;
  setSummary(value: ViewStatus | null): void;
} {
  initializeAppearance();
  const root = document.querySelector<HTMLElement>("#app");
  if (!root) throw new Error("Dashboard root is missing");
  let authenticate = (_value: boolean, _workspace: string | null) => {};
  let runnersSeen = (_value: RunnerPresence | null) => {};
  let breadcrumb = (_value: PageDetail | null) => {};
  let updateSummary = (_summary: ViewStatus | null) => {};
  let counted = (_value: NavigationCounts) => {};
  function Shell() {
    const { pathname, search: routeSearch } = useLocation();
    const route = parseRoute(pathname);
    const issueDetail = route.view === "issues" && route.id !== null;
    const settingsPage = shownSettingsPage(route);
    const onboarding = route.view === "onboarding" || settingsPage === "onboarding";
    const projects =
      route.view === "projects" &&
      settingsAreEditable() &&
      hasProjects() &&
      new URLSearchParams(routeSearch).get("view") !== "setup";
    const settings = settingsPage !== null || projects;
    const settingsOverview = settingsPage === "overview";
    const agentAccounts = route.view === "settings" && route.page === "agent-accounts";
    const [compact, setCompact] = useState(() => route.view !== "notebooks");
    const workView = route.view !== "question";
    const nested = onboarding
      ? null
      : projects
        ? "projects"
        : isWorkspacePage(settingsPage)
          ? settingsPage
          : null;
    const [folded, fold] = useState(false);
    const collapsed = workView && compact;
    const [authenticated, setAuthenticated] = useState(false);
    const [setup, setSetup] = useState<string>();
    const [workspace, setWorkspace] = useState<string | null>(null);
    const [runners, setRunners] = useState<RunnerPresence | null>(null);
    runnersSeen = (value) => setRunners(value);
    const overview = authenticated && route.view === "overview";
    const [detail, setDetail] = useState<PageDetail | null>(null);
    breadcrumb = (value) => setDetail(value);
    const [summary, setSummary] = useState<ViewStatus | null>(null);
    updateSummary = setSummary;
    const [counts, setCounts] = useState<NavigationCounts>({});
    counted = (value) =>
      setCounts((current) =>
        Object.keys(value).every(
          (key) => current[key as Route["view"]] === value[key as Route["view"]],
        )
          ? current
          : { ...current, ...value },
      );
    const [open, setOpen] = useState(false);
    const [help, setHelp] = useState(false);
    const menu = useRef<HTMLButtonElement>(null);
    const navigating = useRef(false);
    authenticate = (value, name) => {
      setAuthenticated(value);
      setSetup(
        value
          ? undefined
          : document.querySelector<HTMLElement>("[data-setup-screen]")?.dataset.setupScreen,
      );
      setWorkspace(name);
      if (!value) {
        setOpen(false);
        setHelp(false);
      }
    };
    /* Why: An admin can install or switch a plugin on another page, so each page change reads the list again. */
    useEffect(() => {
      const abort = new AbortController();
      void loadPluginPages(authenticated, abort.signal);
      return () => abort.abort();
    }, [authenticated, route.view]);
    useEffect(() => {
      if (!authenticated) return;
      const shortcuts = createShortcuts({
        navigate: (path) => void router.navigate(path),
        openHelp: () => setHelp(true),
        onPageKey: (key) =>
          agentAccounts ? agentAccountShortcut(key) : (onPageKey?.(key) ?? false),
      });
      return shortcuts.dispose;
    }, [authenticated, agentAccounts]);
    useEffect(() => {
      if (!authenticated || !settings) return;
      const search = (event: KeyboardEvent) => {
        if (
          event.key !== "/" ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey ||
          event.defaultPrevented ||
          typing(event.target) ||
          document.querySelector('[role="dialog"]') ||
          window.matchMedia(workView ? "(min-width: 1051px)" : "(min-width: 768px)").matches
        )
          return;
        event.preventDefault();
        setOpen(true);
      };
      window.addEventListener("keydown", search);
      return () => window.removeEventListener("keydown", search);
    }, [authenticated, settings, workView]);
    useEffect(() => {
      const scroller = document.querySelector(".settings-scroll");
      if (scroller) scroller.scrollTop = 0;
    }, [settingsPage]);
    useEffect(() => {
      const media = window.matchMedia(workView ? "(min-width: 1051px)" : "(min-width: 768px)");
      const close = () => {
        if (media.matches) {
          navigating.current = true;
          setOpen(false);
        }
      };
      media.addEventListener("change", close);
      return () => media.removeEventListener("change", close);
    }, [workView]);
    useEffect(() => {
      navigating.current = true;
      setOpen(false);
    }, [pathname]);
    const board = authenticated && showsBoard(route, routeSearch);
    const changeLayout = (toBoard: boolean) => {
      const params = new URLSearchParams(routeSearch);
      if (toBoard) {
        params.delete("view");
        params.delete("state");
        params.delete("archive");
      } else params.set("view", "list");
      void router.navigate(
        routePath({ view: "issues", id: null }) + (params.size ? "?" + params.toString() : ""),
      );
    };
    const issueList = authenticated && route.view === "issues" && !route.id;
    return (
      <div
        className="flex min-h-dvh bg-background text-foreground"
        data-work-view={(authenticated && workView) || !!setup || undefined}
        data-page={authenticated ? route.view : undefined}
      >
        <a
          href="#content"
          className="sr-only fixed left-4 top-4 z-50 rounded-base border border-border bg-main p-3 text-main-foreground focus:not-sr-only"
          onClick={(event) => {
            event.preventDefault();
            document.querySelector<HTMLElement>("#content")?.focus();
          }}
        >
          Skip to content
        </a>
        {authenticated && !onboarding && (
          <Sidebar
            id="desktop-navigation"
            className="ds-sidebar hidden shrink-0 md:block"
            data-collapsed={collapsed || undefined}
          >
            <div className="sticky top-0 flex h-dvh min-h-0 flex-col">
              <SidebarHeader>
                {workView ? (
                  <button
                    className="workspace-menu-toggle"
                    type="button"
                    aria-label={collapsed ? "Expand menu" : "Collapse menu"}
                    title={collapsed ? "Expand menu" : "Collapse menu"}
                    aria-expanded={!collapsed}
                    aria-controls="desktop-navigation"
                    onClick={() => setCompact((value) => !value)}
                  >
                    {collapsed ? (
                      <Menu aria-hidden="true" />
                    ) : (
                      <>
                        <b>Menu</b>
                        <ChevronsLeft aria-hidden="true" />
                      </>
                    )}
                  </button>
                ) : (
                  <SidebarBrand workspace={workspace} />
                )}
              </SidebarHeader>
              <SidebarContent>
                <Navigation route={route} counts={counts} flyout />
              </SidebarContent>
              {!workView && settingsAreEditable() && <SidebarRunners runners={runners} />}
            </div>
          </Sidebar>
        )}
        <div
          className={`flex min-w-0 flex-1 flex-col${board ? " h-dvh" : issueList ? " issue-shell" : authenticated && settings ? " settings-shell" : overview ? " h-dvh" : ""}`}
        >
          <header className="ds-topbar sticky top-0 z-20 shrink-0 justify-between">
            <div className="flex min-w-0 items-center gap-3">
              {authenticated && !onboarding && (
                <Sheet
                  open={open}
                  onOpenChange={(next) => {
                    navigating.current = false;
                    setOpen(next);
                  }}
                >
                  <SheetTrigger
                    render={
                      <Button
                        ref={menu}
                        type="button"
                        variant="neutral"
                        size="icon"
                        className="md:hidden mobile-nav-trigger"
                        aria-label="Open navigation"
                      />
                    }
                  >
                    <Menu className="size-4" aria-hidden="true" />
                  </SheetTrigger>
                  <SheetContent
                    side="left"
                    className="w-72 max-w-[calc(100%-2rem)] gap-0 bg-secondary-background p-0"
                    initialFocus={() =>
                      (settings &&
                        document.querySelector<HTMLElement>(
                          '[role="dialog"] [data-settings-search]',
                        )) ||
                      true
                    }
                    finalFocus={() =>
                      navigating.current
                        ? document.querySelector<HTMLElement>("#content")
                        : menu.current
                    }
                  >
                    <div className="shrink-0 border-b border-border p-5 pr-14">
                      <SheetTitle>Paws navigation</SheetTitle>
                      <SheetDescription className="sr-only">Dashboard pages</SheetDescription>
                    </div>
                    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-3">
                      <Navigation
                        route={route}
                        counts={counts}
                        onNavigate={() => {
                          navigating.current = true;
                          setOpen(false);
                        }}
                      />
                    </div>
                  </SheetContent>
                </Sheet>
              )}
              {setup ? (
                <div className="ds-crumbs flex items-center">
                  <div className="workspace-home">
                    <span className="ds-brand" aria-hidden="true">
                      P
                    </span>
                    <b>Paws</b>
                  </div>
                  <span className="ds-crumb-sep" aria-hidden="true">
                    /
                  </span>
                  <span aria-current="page">Onboarding</span>
                </div>
              ) : (
                <Breadcrumb authenticated={authenticated} route={route} detail={detail} />
              )}
            </div>
            {setup === "admin" && summary && <PageStatus {...summary} />}
            {setup === "member" && <PageStatus tone="warn" label="Waiting for admin" />}
            {authenticated &&
              (board ||
                (issueList && showsBacklog(routeSearch)) ||
                overview ||
                route.view === "settings" ||
                route.view === "runners" ||
                route.view === "repositories" ||
                route.view === "projects" ||
                onboarding ||
                route.view === "workspace") &&
              summary && <PageStatus {...summary} />}
            {authenticated &&
              route.view === "workspace" &&
              !onboarding &&
              settingsAreEditable() &&
              !summary &&
              settingsPage && (
                <WorkspaceEditStatus
                  key={settingsPage + routeSearch}
                  section={SETTINGS_PAGES.find((p) => p.id === settingsPage)!.name}
                />
              )}
            {issueList && (
              <div className="kb-switch issue-views" role="group" aria-label="Issues layout">
                <button
                  aria-label="Board"
                  title="Board"
                  type="button"
                  aria-pressed={board}
                  onClick={() => changeLayout(true)}
                >
                  <Columns3 size={15} />
                  <span>Board</span>
                </button>
                <button
                  aria-label="List"
                  title="List"
                  type="button"
                  aria-pressed={!board}
                  onClick={() => changeLayout(false)}
                >
                  <List size={16} />
                  <span>List</span>
                </button>
              </div>
            )}
            {authenticated && issueDetail && detail?.status && <PageStatus {...detail.status} />}
            {authenticated && route.view === "settings" && !summary && (
              <PageStatus
                tone="ok"
                label={localWorkspace() ? "Local owner" : "Signed in"}
                detail={
                  localWorkspace()
                    ? "This computer"
                    : SIGN_IN_SERVICE + " · " + (settingsAreEditable() ? "Admin" : "Member")
                }
              />
            )}
            {authenticated && route.view === "costs" && <MonthlySpend key={workspaceReader()} />}
            <div className="flex shrink-0 items-center gap-2 workspace-actions">
              {authenticated && issueDetail && detail?.view && (
                <IssueViewButton view={detail.view} />
              )}
              {authenticated && (
                <CommandPalette onNavigate={(path) => void router.navigate(path)} />
              )}
              {authenticated && onboarding && settingsAreEditable() && (
                <Link
                  className="work-settings"
                  aria-label="Workspace settings"
                  title="Workspace settings"
                  to={routePath({ view: "workspace", page: "overview" })}
                >
                  <Briefcase size={14} />
                  <span>Workspace settings</span>
                </Link>
              )}
              {authenticated &&
                (!onboarding || !settingsAreEditable()) &&
                workView &&
                route.view !== "settings" && (
                  <Link
                    className="work-settings"
                    aria-label="My settings"
                    title="My settings"
                    to={routePath({ view: "settings" })}
                  >
                    <Settings size={14} aria-hidden="true" /> <span>My settings</span>
                  </Link>
                )}
              {authenticated && workView && (
                <span className="workspace-divider" aria-hidden="true" />
              )}
              <AppearanceControl />
            </div>
          </header>
          <div
            className={authenticated && nested ? "workspace-frame" : "contents"}
            data-folded={folded || undefined}
          >
            {authenticated && nested && <WorkspaceNavigation page={nested} />}
            <div
              data-workspace-page={(authenticated && nested) || undefined}
              className={
                onboarding
                  ? "ob-scroll"
                  : overview
                    ? "inbox-scroll"
                    : board
                      ? "overview-scroll min-h-0 flex-1 overflow-auto"
                      : issueList
                        ? "issue-scroll"
                        : authenticated
                          ? issueDetail
                            ? "issue-content flex w-full flex-1 flex-col"
                            : settings
                              ? nested
                                ? "settings-scroll settings-page workspace-detail workspace-pane"
                                : "settings-scroll settings-page personal-settings"
                              : "ds-page extra-page"
                          : setup
                            ? "ob-scroll"
                            : "mx-auto flex w-full max-w-xl flex-col gap-6 p-6"
              }
            >
              {authenticated && nested && (
                <WorkspaceTrail
                  page={nested}
                  plugin={route.view === "workspace" && route.plugin ? summary?.detail : undefined}
                  folded={folded}
                  toggle={() => fold((v) => !v)}
                />
              )}
              <ControllerRegions />
            </div>
          </div>
          {authenticated && (
            <div
              className={
                issueDetail
                  ? "issue-page-footer sticky bottom-0 mt-auto"
                  : "bottom-0 z-10 mt-auto md:sticky"
              }
            >
              <div id="page-chrome" />
              {!workView && (
                <KeyboardFooter
                  shortcuts={
                    issueList
                      ? ISSUE_LIST_SHORTCUTS
                      : agentAccounts
                        ? [...AGENT_ACCOUNT_SHORTCUTS, ["?", "all shortcuts"]]
                        : settingsOverview
                          ? [...SETTINGS_OVERVIEW_SHORTCUTS, ["?", "all shortcuts"]]
                          : settings
                            ? [...SETTINGS_SHORTCUTS, ["?", "all shortcuts"]]
                            : [
                                ["g i", "issues"],
                                ["g m", "merge queue"],
                                ["?", "all shortcuts"],
                              ]
                  }
                />
              )}
            </div>
          )}
          {authenticated && (
            <ShortcutsHelp
              open={help}
              onOpenChange={setHelp}
              overview={overview}
              issues={issueList}
              issueDetail={issueDetail}
              settings={settings}
              agentAccounts={agentAccounts}
              settingsOverview={settingsOverview}
            />
          )}
        </div>
      </div>
    );
  }
  const router = createBrowserRouter([{ path: "*", element: <Shell /> }], {
    basename: routerBase(location.pathname) || "/",
  });
  flushSync(() => createRoot(root).render(<RouterProvider router={router} />));
  return {
    router,
    setBreadcrumb(value) {
      flushSync(() => breadcrumb(value));
    },
    setSummary(value) {
      updateSummary(value);
    },
    setCounts(value) {
      flushSync(() => counted(value));
    },
    setRunners(value) {
      flushSync(() => runnersSeen(value));
    },
    setAuthenticated(value, workspace) {
      flushSync(() => authenticate(value, workspace));
    },
  };
}
