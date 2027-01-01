import { isIssueKey } from "../../../core";
import { Dialog } from "@base-ui/react/dialog";
import {
  BookOpen,
  Bug,
  Building2,
  ChartColumn,
  FolderGit2,
  Briefcase,
  GitPullRequestArrow,
  LayoutDashboard,
  ListTodo,
  LogOut,
  Plus,
  Search,
  Server,
  Settings,
  Stamp,
  Workflow,
  type LucideIcon,
} from "lucide-react";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { useLocation } from "react-router";
import {
  ISSUES_API_PATH,
  MERGE_QUEUE_API_PATH,
  parseIssueListResponse,
  parseMergeQueueResponse,
  type IssueListItem,
  type Means,
  type MergeQueueResponse,
  type StatusItemSource,
} from "../contract";
import { journalCaught } from "../journal";
import { safeHref } from "./format";
import { statusLine } from "./meaning";
import { NAVIGATION, PAGES, pageTitle, visiblePage } from "./navigation";
import { pluginPageLinks, PLUGIN_PAGE_ICONS } from "./plugin-page-links";
import { issueSearchText } from "./issue-filter";
import { parseRoute, routePath, type Route } from "./route";
import { openableSettingsPages, settingsPageRoute } from "./settings-pages";
import { PAGE_SHORTCUTS, typing } from "./shortcuts";
import { GridRow, KeyboardFooter, StatusGlyph } from "./ui/design";

export type PaletteGroup = "Recent" | "Issues" | "Pull requests" | "Pages" | "Actions" | "Settings";

export type PaletteItem = {
  group: PaletteGroup;
  title: string;
  path: string;
  issue: string | null;
  code?: string;
  state?: Means;
  icon?: LucideIcon;
  detail?: string;
  shortcut?: string;
  source?: StatusItemSource;
  run?(): void;
};

export type PaletteData = { issues: IssueListItem[]; queue: MergeQueueResponse | null };

const GROUP_LIMIT = 8;
const RECENT_LIMIT = 5;
const RECENT_STORAGE = "paws.recentIssues";

const PAGE_ICONS = {
  overview: LayoutDashboard,
  issues: ListTodo,
  workflows: Workflow,
  approvals: Stamp,
  mergeQueue: GitPullRequestArrow,
  findings: Bug,
  runners: Server,
  notebooks: BookOpen,
  costs: ChartColumn,
  repositories: FolderGit2,
  projects: Briefcase,
};

const viewItems = (): PaletteItem[] => [
  ...NAVIGATION.flatMap((group) => group.views)
    .filter(visiblePage)
    .map((view) => {
      const shortcut = PAGE_SHORTCUTS.find((entry) => entry.route.view === view)?.keys;
      return {
        group: "Pages" as const,
        title: pageTitle(view),
        path: routePath({ view, id: null } as Route),
        issue: null,
        icon: PAGE_ICONS[view],
        ...(shortcut === undefined ? {} : { shortcut }),
      };
    }),
  ...pluginPageLinks().map(({ plugin, title, icon }) => ({
    ...{ group: "Pages" as const, title, issue: null, icon: PLUGIN_PAGE_ICONS[icon] },
    path: routePath({ view: "page", plugin }),
  })),
];

function settingsItems(needle: string): PaletteItem[] {
  const has = (text: string) => text.toLowerCase().includes(needle);
  return openableSettingsPages().flatMap((page) => {
    const route = settingsPageRoute(page.id);
    const title = `${PAGES[route.view].title} · ${page.name}`;
    const section = has(title) ? undefined : page.sections.find(has);
    if (!has(title) && !has(page.description) && section === undefined) return [];
    return [
      {
        group: "Settings" as const,
        title: section === undefined ? title : `${title} · ${section}`,
        path: `${routePath(route)}${section === undefined ? "" : `?q=${encodeURIComponent(section)}`}`,
        issue: null,
        icon: route.view === "workspace" ? Building2 : Settings,
        detail: "Setting",
      },
    ];
  });
}

const matches = (needle: string, fields: Array<string | number | null | undefined>) =>
  fields.some((field) => field != null && String(field).toLowerCase().includes(needle));

function issueItem(issue: IssueListItem, group: PaletteGroup): PaletteItem {
  return {
    group,
    title: issue.title,
    path: routePath({ view: "issues", id: issue.id }),
    issue: issue.id,
    code: issue.id,
    state: issue.status.means,
    detail: statusLine(issue.status),
    ...(issue.source === undefined ? {} : { source: issue.source }),
  };
}

function issueItems(needle: string, issues: IssueListItem[]): PaletteItem[] {
  return issues
    .filter((issue) => issueSearchText(issue).includes(needle))
    .sort((a, b) => Number(b.id.toLowerCase() === needle) - Number(a.id.toLowerCase() === needle))
    .slice(0, GROUP_LIMIT)
    .map((issue) => issueItem(issue, "Issues"));
}

/* Invariant: The issues opened last in this browser. Before the list has loaded only their ids are known. */
function recentItems(ids: string[], issues: IssueListItem[] | null): PaletteItem[] {
  return ids.flatMap((id) => {
    if (issues === null)
      return [
        {
          group: "Recent" as const,
          title: "",
          path: routePath({ view: "issues", id }),
          issue: id,
          code: id,
        },
      ];
    const issue = issues.find((entry) => entry.id === id);
    return issue ? [issueItem(issue, "Recent")] : [];
  });
}

function pullItems(needle: string, queue: MergeQueueResponse | null): PaletteItem[] {
  if (!queue) return [];
  const repository = (id: string) =>
    [...queue.entries, ...queue.history].find((entry) => entry.itemId === id)?.repository ?? null;
  return queue.issues
    .flatMap((issue) => (issue.pr ? [{ issue, pr: issue.pr, repo: repository(issue.id) }] : []))
    .filter(({ issue, pr, repo }) =>
      matches(needle.replace(/^#/, ""), [
        issue.id,
        issue.title,
        pr.number,
        pr.title,
        pr.head,
        pr.state,
        repo,
      ]),
    )
    .slice(0, GROUP_LIMIT)
    .map(({ issue, pr, repo }) => ({
      group: "Pull requests",
      title: pr.title ?? issue.title,
      path: routePath({ view: "issues", id: issue.id }),
      issue: issue.id,
      code: `#${pr.number}`,
      icon: GitPullRequestArrow,
      detail: [repo, pr.head].filter(Boolean).join(" · "),
    }));
}

function actionItems(): PaletteItem[] {
  const items: PaletteItem[] = [];
  if (document.querySelector("#new-work details"))
    items.push({
      group: "Actions",
      title: "New work",
      path: routePath({ view: "issues", id: null }),
      issue: null,
      icon: Plus,
      run: () => {
        const form = document.querySelector<HTMLDetailsElement>("#new-work details");
        if (!form) return;
        form.open = true;
        form.querySelector<HTMLElement>("input, textarea")?.focus();
      },
    });
  if (document.querySelector("#workspace-signout"))
    items.push({
      group: "Actions",
      title: "Sign out",
      path: routePath({ view: "settings", page: "account" }),
      issue: null,
      icon: LogOut,
      run: () => document.querySelector<HTMLElement>("#workspace-signout")?.click(),
    });
  return items;
}

export function paletteItems(
  query: string,
  data: PaletteData = { issues: [], queue: null },
  actions: PaletteItem[] = [],
): PaletteItem[] {
  const text = query.trim();
  const needle = text.toLowerCase();
  const pages = viewItems().filter((item) => item.title.toLowerCase().includes(needle));
  const settings = settingsItems(needle);
  const run = actions.filter((item) => item.title.toLowerCase().includes(needle));
  if (!needle) return [...pages, ...run, ...settings];
  const issues = issueItems(needle, data.issues);
  const id = text;
  const pulls = pullItems(needle, data.queue);
  const typed: PaletteItem[] =
    isIssueKey(text) &&
    !issues.length &&
    !pages.length &&
    !settings.length &&
    !run.length &&
    !pulls.length
      ? [
          {
            group: "Issues",
            title: "Open issue",
            path: routePath({ view: "issues", id }),
            issue: id,
            code: id,
            icon: ListTodo,
          },
        ]
      : [];
  const work = [...typed, ...issues, ...pulls];
  const named = [
    ...viewItems().map((item) => item.title),
    ...openableSettingsPages().map((page) => page.name),
  ];
  return named.some((name) => name.toLowerCase().startsWith(needle))
    ? [...pages, ...settings, ...work, ...run]
    : [...work, ...pages, ...run, ...settings];
}

function readRecentIssues(): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(RECENT_STORAGE) ?? "[]");
    return Array.isArray(saved) ? saved.filter((id) => typeof id === "string") : [];
  } catch (error) {
    journalCaught(error, "command-palette.readRecentIssues", null);
    return [];
  }
}

function rememberIssue(id: string): void {
  const ids = [id, ...readRecentIssues().filter((entry) => entry !== id)];
  try {
    localStorage.setItem(RECENT_STORAGE, JSON.stringify(ids.slice(0, RECENT_LIMIT + 1)));
  } catch (error) {
    journalCaught(error, "command-palette.rememberIssue", null);
  }
}

async function readList<T>(
  path: string,
  parse: (input: unknown) => { ok: true; response: T } | { ok: false; error: string },
): Promise<T | null> {
  try {
    const response = await fetch(path, {
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    if (!response.ok) return null;
    const parsed = parse(await response.json());
    return parsed.ok ? parsed.response : null;
  } catch (error) {
    journalCaught(error, "command-palette.readList", null);
    return null;
  }
}

function modifier(key: string): string {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform)
    ? `⌘${key}`
    : `Ctrl ${key}`;
}

export function shortcutLabel(): string {
  return modifier("K");
}

function pageHasFilter(route: Route): boolean {
  return (
    route.view === "settings" ||
    route.view === "workspace" ||
    [
      ...document.querySelectorAll<HTMLInputElement>(
        ".ds-filter-field input, .il-search input, input[data-merge-search]",
      ),
    ].some((field) => !field.disabled && field.getClientRects().length > 0)
  );
}

function Title({ text, needle }: { text: string; needle: string }) {
  const at = needle ? text.toLowerCase().indexOf(needle) : -1;
  if (at < 0) return <span className="palette-title">{text}</span>;
  return (
    <span className="palette-title">
      {text.slice(0, at)}
      <b>{text.slice(at, at + needle.length)}</b>
      {text.slice(at + needle.length)}
    </span>
  );
}

export function CommandPalette({ onNavigate }: { onNavigate(path: string): void }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const navigated = useRef(false);
  const pending = useRef<PaletteItem["run"]>(undefined);
  const trigger = useRef<HTMLButtonElement>(null);
  const listbox = useId();
  const [data, setData] = useState<PaletteData | null>(null);
  const [recent, setRecent] = useState<string[]>([]);
  const [actions, setActions] = useState<PaletteItem[]>([]);
  const { pathname } = useLocation();
  const needle = query.trim().toLowerCase();
  const items = [
    ...(needle ? [] : recentItems(recent, data?.issues ?? null)),
    ...paletteItems(query, data ?? undefined, actions),
  ];
  const current = Math.min(active, items.length - 1);
  const groups = [...new Set(items.map((item) => item.group))];

  useEffect(() => {
    const route = parseRoute(pathname);
    if (route.view === "issues" && route.id !== null) rememberIssue(route.id);
  }, [pathname]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const modified = event.metaKey || event.ctrlKey;
      if (event.key === "/") {
        if (
          modified ||
          event.altKey ||
          event.defaultPrevented ||
          typing(event.target) ||
          document.querySelector('[role="dialog"], dialog[open], .issue-picker:popover-open') ||
          pageHasFilter(parseRoute(pathname))
        )
          return;
      } else if (event.key.toLowerCase() !== "k" || !modified) return;
      event.preventDefault();
      setOpen(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pathname]);

  useEffect(() => {
    if (!open) return;
    navigated.current = false;
    pending.current = undefined;
    setQuery("");
    setActive(0);
    const route = parseRoute(pathname);
    const shown = route.view === "issues" ? route.id : null;
    setRecent(
      readRecentIssues()
        .filter((id) => id !== shown)
        .slice(0, RECENT_LIMIT),
    );
    setActions(actionItems());
    let live = true;
    void Promise.all([
      readList(ISSUES_API_PATH, parseIssueListResponse),
      readList(MERGE_QUEUE_API_PATH, parseMergeQueueResponse),
    ]).then(([list, queue]) => {
      if (live) setData({ issues: list?.issues ?? [], queue });
    });
    return () => {
      live = false;
      setData(null);
    };
  }, [open]);

  useEffect(() => {
    if (open)
      document.getElementById(`${listbox}-${current}`)?.scrollIntoView?.({ block: "nearest" });
  }, [open, listbox, current]);

  const choose = (item: PaletteItem | undefined, inTracker = false) => {
    if (!item) return;
    if (inTracker && item.source?.url) {
      setOpen(false);
      const href = safeHref(item.source.url);
      if (href) window.open(href, "_blank", "noopener,noreferrer");
      return;
    }
    navigated.current = true;
    pending.current = item.run;
    setOpen(false);
    onNavigate(item.path);
  };

  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    const modified = event.metaKey || event.ctrlKey;
    const letter = event.target === input.current || modified ? "" : event.key;
    const step =
      event.key === "ArrowDown" || letter === "j"
        ? 1
        : event.key === "ArrowUp" || letter === "k"
          ? -1
          : 0;
    if (step !== 0) {
      event.preventDefault();
      if (items.length > 0) setActive((current + step + items.length) % items.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      choose(items[current], modified);
    } else if (letter === "/") {
      event.preventDefault();
      input.current?.focus();
    }
  };

  return (
    <Dialog.Root
      open={open}
      onOpenChange={setOpen}
      onOpenChangeComplete={(shown) => {
        if (!shown && pending.current) setTimeout(pending.current);
        pending.current = undefined;
      }}
    >
      <Dialog.Trigger
        render={<button ref={trigger} type="button" className="ds-jump" aria-label="Jump to…" />}
      >
        <Search aria-hidden="true" />
        <span className="hidden sm:inline">Search or jump to…</span>
        <kbd className="ds-key hidden sm:inline">{shortcutLabel()}</kbd>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Backdrop className="palette-scrim" />
        <Dialog.Popup
          initialFocus={input}
          finalFocus={() =>
            navigated.current ? document.querySelector<HTMLElement>("#content") : trigger.current
          }
          className="palette"
          onKeyDown={onKeyDown}
        >
          <Dialog.Title className="sr-only">Jump to</Dialog.Title>
          <div className="palette-field">
            <Search size={14} strokeWidth={1.6} aria-hidden="true" />
            <input
              ref={input}
              role="combobox"
              aria-label="Jump to"
              aria-expanded={items.length > 0}
              aria-controls={listbox}
              aria-autocomplete="list"
              aria-activedescendant={current >= 0 ? `${listbox}-${current}` : undefined}
              placeholder="Search pages, settings, issues and pull requests…"
              autoComplete="off"
              spellCheck={false}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setActive(0);
              }}
            />
            <kbd className="ds-key" aria-hidden="true">
              esc
            </kbd>
          </div>
          <div
            id={listbox}
            role="listbox"
            aria-label="Results"
            aria-activedescendant={current >= 0 ? `${listbox}-${current}` : undefined}
            tabIndex={0}
            className="palette-results"
            data-codes={items.some((item) => item.code) || undefined}
          >
            {groups.map((group) => (
              <div key={group} role="group" aria-labelledby={`${listbox}-${group}`}>
                <div id={`${listbox}-${group}`} className="palette-group">
                  {group}
                </div>
                {items.map(
                  (item, index) =>
                    item.group === group && (
                      <GridRow
                        key={`${item.path}:${item.title}`}
                        id={`${listbox}-${index}`}
                        role="option"
                        aria-selected={index === current}
                        selected={index === current}
                        className="palette-row"
                        onMouseMove={() => setActive(index)}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={(event) => choose(item, event.metaKey || event.ctrlKey)}
                      >
                        <span className="palette-icon" aria-hidden="true">
                          {item.state ? (
                            <StatusGlyph state={item.state} glyphOnly />
                          ) : (
                            item.icon && <item.icon size={16} strokeWidth={1.6} />
                          )}
                        </span>
                        <span className="palette-code">{item.code}</span>
                        <Title text={item.title} needle={needle} />
                        {item.shortcut ? (
                          <kbd className="ds-key">{item.shortcut}</kbd>
                        ) : (
                          <span className="palette-detail">{item.detail}</span>
                        )}
                      </GridRow>
                    ),
                )}
              </div>
            ))}
          </div>
          {items.length === 0 && (
            <p role="status" className="palette-empty">
              {data ? "No pages, settings, issues or pull requests match." : "Searching…"}
            </p>
          )}
          {items.length > 0 && (
            <KeyboardFooter
              shortcuts={[
                ["↑↓", "move"],
                ["↵", "open"],
                ...(items[current]?.source?.url
                  ? ([[modifier("↵"), `open in ${items[current].source.label}`]] as const)
                  : []),
              ]}
            />
          )}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
