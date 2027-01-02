import {
  useEffect,
  useState,
  useRef,
  useLayoutEffect,
  type DragEvent,
  type ReactNode,
} from "react";
import { Menu } from "@base-ui/react/menu";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CircleDashed,
  CircleDot,
  CirclePause,
  CircleSlash,
  FolderGit2,
  Briefcase,
  Ellipsis,
  Inbox,
  MessageCircleQuestion,
  Play,
  X,
  type LucideIcon,
} from "lucide-react";
import type { OverviewIssue, OverviewResponse } from "../contract";
import type { Lane } from "./meaning";
import { routeHref } from "./route";
import { boardSetting, saveBoardSetting } from "./board-view";
import { localWorkspace } from "./workspace-identity";
import { journalCaught } from "../journal";

export function useIssueScope(
  overview: OverviewResponse,
  backlog: Map<string, { repo: string }>,
  search: string,
  update: (search: string) => void,
) {
  const params = new URLSearchParams(search);
  const byProject =
    !localWorkspace() && (params.has("project") || overview.issues.some((row) => !!row.project));
  const local = localWorkspace();
  const [repo, setRepo] = useState(params.get("repo") || "");
  const [project, setProject] = useState(byProject ? params.get("project") || "" : "");
  const [query, setQuery] = useState(params.get("q") || "");

  useLayoutEffect(() => {
    setRepo(params.get("repo") || "");
    setProject(byProject ? params.get("project") || "" : "");
    setQuery(params.get("q") || "");
  }, [search, byProject]);
  const projects = new Map<string, string>();
  const repos = new Set<string>();
  for (const row of overview.issues) {
    if (row.project) projects.set(row.project.id, row.project.name);
    else if (byProject) projects.set("none", "No project");
    if (row.repository) repos.add(row.repository);
  }
  for (const proposal of backlog.values()) {
    repos.add(proposal.repo);
    if (byProject) projects.set("none", "No project");
  }
  function change(nextRepo: string, nextProject: string, text = query) {
    setQuery(text);
    setRepo(nextRepo);
    setProject(nextProject);
    const q = new URLSearchParams(params);
    if (text) q.set("q", text);
    else q.delete("q");
    if (nextRepo) q.set("repo", nextRepo);
    else q.delete("repo");
    if (nextProject) q.set("project", nextProject);
    else q.delete("project");
    update(q.size ? "?" + q.toString() : "");
  }
  const filter = (kind: "project" | "folder" | "repository") => {
    const isProject = kind === "project";
    const choices = isProject ? projects : new Map([...repos].map((s) => [s, s]));
    const value = isProject ? project : repo;
    if (value && !choices.has(value)) choices.set(value, value);
    return (
      <label className="ds-filter-field issue-scope">
        {isProject ? <Briefcase size={14} /> : <FolderGit2 size={14} />}
        <select
          aria-label={"Filter by " + kind}
          value={value}
          onChange={(e) =>
            isProject ? change(repo, e.target.value) : change(e.target.value, project)
          }
        >
          <option value="">
            {isProject ? "All projects" : local ? "All folders" : "All repositories"}
          </option>
          {[...choices]
            .sort((a, b) => a[1].localeCompare(b[1]))
            .map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
        </select>
      </label>
    );
  };
  return {
    repo,
    byProject,
    project,
    query,
    search: (text: string) => change(repo, project, text),
    clear: () => change("", "", ""),
    controls: (
      <>
        {byProject && filter("project")}
        {(!byProject || repo) && filter(local ? "folder" : "repository")}
      </>
    ),
  };
}

const lanes = {
  backlog: { icon: Inbox, empty: "Use New work to add a backlog item." },
  waiting: { icon: CircleDashed, empty: "Nothing waits" },
  active: { icon: CircleDot, empty: "No work in progress" },
  needs: { icon: MessageCircleQuestion, empty: "Nothing needs you" },
  paused: { icon: CirclePause, empty: "Nothing is paused" },
  done: { icon: CheckCircle2, empty: "No finished work" },
  cancelled: { icon: CircleSlash, empty: "No cancelled work" },
} satisfies Record<Lane, { icon: LucideIcon; empty: string }>;
type Column = { id: Lane; name: string; rows: string[] };
type Order = Partial<Record<Lane, string[]>>;
type Action = "pause" | "resume";
type Permission = { signature: string; action?: Action | undefined };
type Props = {
  overview: OverviewResponse;
  summary: (total: number, needs: number) => void;
  groups: Column[];
  empty: boolean;
  byProject?: boolean;
  selected?: string | undefined;
  reset: () => void;
  control?: ((action: Action, workItemId: string, version: number) => Promise<boolean>) | undefined;
  renderRow: (
    id: string,
    selected: boolean,
    resume: (() => Promise<void>) | undefined,
    pending: string,
  ) => ReactNode;
};

const orderKey = "paws.issues.cardOrder";
function savedOrder(): Order {
  const order: Order = {};
  try {
    const values = JSON.parse(boardSetting(orderKey) ?? "{}") as Record<string, unknown>;
    for (const lane of Object.keys(lanes) as Lane[]) {
      const rows = values[lane];
      if (Array.isArray(rows))
        order[lane] = [
          ...new Set(rows.filter((entry): entry is string => typeof entry === "string")),
        ];
    }
  } catch (error) {
    journalCaught(error, "board.order", null);
  }
  return order;
}

function destination(item: OverviewIssue | undefined, action?: Action): Lane | undefined {
  if (!item || !action) return;
  if (action === "pause") return "paused";
  return item.state === "queued" ? "waiting" : "active";
}

function useActions(overview: OverviewResponse, enabled: boolean) {
  const [permissions, setPermissions] = useState<Record<string, Permission>>({});
  const entries = overview.issues.filter(
    (issue) =>
      enabled &&
      issue.workItemId &&
      issue.version !== undefined &&
      (issue.workState === "paused" || ["queued", "running", "verifying"].includes(issue.state)),
  );
  function signature(item: OverviewIssue) {
    return [item.workItemId, item.version, item.state, item.workState].join("/");
  }

  useEffect(() => {
    const abort = new AbortController();
    for (const item of entries) {
      const token = signature(item);
      if (permissions[item.id]?.signature === token) continue;
      void (async () => {
        let action: Action | undefined;
        try {
          const res = await fetch("/api/execution-controls?itemId=" + encodeURIComponent(item.id), {
            signal: abort.signal,
          });
          const data = res.ok ? await res.json() : null;
          const expected = item.workState === "paused" ? "resume" : "pause";
          if (data?.available && Array.isArray(data.actions) && data.actions.includes(expected))
            action = expected;
        } catch (error) {
          if (!abort.signal.aborted) journalCaught(error, "board.controls", null);
        }
        if (!abort.signal.aborted)
          setPermissions((old) => ({ ...old, [item.id]: { signature: token, action } }));
      })();
    }
    return () => abort.abort();
  }, [overview, enabled]);
  return (item?: OverviewIssue) => {
    if (!item || !enabled) return;
    const entry = permissions[item.id];
    return entry?.signature === signature(item) ? entry.action : undefined;
  };
}

function CardMenu({
  id,
  action,
  move,
  run,
  up,
  down,
  disabled,
}: {
  id: string;
  action?: Action;
  move: (direction: -1 | 1) => void;
  run: () => void;
  up: boolean;
  down: boolean;
  disabled: boolean;
}) {
  const href = routeHref({ view: "issues", id });
  return (
    <Menu.Root modal={false}>
      <Menu.Trigger type="button" className="kb-more" aria-label={"Actions for " + id}>
        <Ellipsis size={16} />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner align="end" sideOffset={4} className="kb-position">
          <Menu.Popup className="kb-menu">
            <Menu.Item onClick={() => window.location.assign(href)}>
              <ArrowUpRight size={15} />
              Open issue
            </Menu.Item>
            {action && (
              <Menu.Item disabled={disabled} onClick={run}>
                {action === "pause" ? (
                  <>
                    <CirclePause size={15} />
                    Pause work
                  </>
                ) : (
                  <>
                    <Play size={15} />
                    Resume work
                  </>
                )}
              </Menu.Item>
            )}
            {(up || down) && (
              <>
                <Menu.Separator />
                <Menu.Item disabled={!up} onClick={() => move(-1)}>
                  <ArrowUp size={15} />
                  Move up
                </Menu.Item>
                <Menu.Item disabled={!down} onClick={() => move(1)}>
                  <ArrowDown size={15} />
                  Move down
                </Menu.Item>
              </>
            )}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

type Drag = { id: string; lane: Lane };
type Target = { lane: Lane; index: number };

export function Kanban({
  overview,
  summary,
  groups,
  empty,
  byProject,
  selected,
  reset,
  control,
  renderRow,
}: Props) {
  const [order, arrange] = useState<Order>(savedOrder);
  const [drag, dragging] = useState<Drag>();
  const [target, aim] = useState<Target>();
  const [message, notify] = useState("");
  const [pending, busy] = useState("");
  const [compact, narrow] = useState(false);
  const [current, activate] = useState(0);
  const rail = useRef<HTMLDivElement>(null);
  const requestedColumn = useRef<number | null>(null);
  const items = new Map(overview.issues.map((issue) => [issue.id, issue]));
  const actionFor = useActions(overview, !!control);
  const columns = Object.keys(lanes).flatMap((id) => {
    const column = groups.find((g) => g.id === id);
    if (!column) return [];
    const placed = order[column.id] ?? [];
    const rows = [
      ...placed.filter((k) => column.rows.includes(k)),
      ...column.rows.filter((k) => !placed.includes(k)),
    ];
    return [{ ...column, rows }];
  });
  const ids = columns.flatMap((c) => c.rows);
  const attention = columns.find((c) => c.id === "needs")?.rows.length ?? 0;
  useLayoutEffect(() => summary(ids.length, attention), [ids.length, attention]);
  const active = selected && ids.includes(selected) ? selected : ids[0];
  const match = columns.findIndex((g) => g.rows.length);
  const destinationLane = drag && destination(items.get(drag.id), actionFor(items.get(drag.id)));
  const selectedIndex = Math.min(current, columns.length - 1);
  const backlogVisible = columns[0]?.id === "backlog";
  const previousView = useRef(backlogVisible);
  useLayoutEffect(() => {
    if (backlogVisible !== previousView.current) {
      previousView.current = backlogVisible;
      scrollToColumn(0, false);
    }
  }, [backlogVisible]);
  function scrollToColumn(index: number, animate = true) {
    const track = rail.current;
    if (!track) return;
    const col = track.children[index] as HTMLElement;
    if (!col || track.scrollWidth <= track.clientWidth + 2) return;
    requestedColumn.current = index;
    activate(index);
    track.scrollTo({
      left: col.offsetLeft - (track.firstElementChild as HTMLElement).offsetLeft,
      behavior:
        animate && !matchMedia("(prefers-reduced-motion: reduce)").matches ? "smooth" : "instant",
    });
  }
  useLayoutEffect(() => {
    const track = rail.current;
    if (!track) return;
    function update() {
      if (!track || !track.firstElementChild || !track.children[1]) return;
      const overflow = track.scrollWidth > track.clientWidth + 2;
      narrow(overflow);
      if (!overflow) {
        activate(0);
        requestedColumn.current = null;
        return;
      }
      const start = (track.firstElementChild as HTMLElement).offsetLeft;
      const step = (track.children[1] as HTMLElement).offsetLeft - start;

      const requested = requestedColumn.current;
      if (requested !== null) {
        const left = step * requested - track.scrollLeft;
        const right = left + track.firstElementChild.clientWidth;
        if (left >= -3 && right <= track.clientWidth + 3) {
          activate(requested);
          return;
        }
      }
      activate(Math.max(0, Math.round(track.scrollLeft / step)));
    }
    const release = () => {
      requestedColumn.current = null;
    };
    track.addEventListener("pointerdown", release);
    track.addEventListener("wheel", release);
    const resize = new ResizeObserver(update);
    resize.observe(track);
    track.addEventListener("scroll", update);
    update();
    return () => {
      resize.disconnect();
      track.removeEventListener("scroll", update);
      track.removeEventListener("pointerdown", release);
      track.removeEventListener("wheel", release);
    };
  }, [match < 0, columns.length]);
  useLayoutEffect(() => {
    if (match >= 0 && rail.current && !columns[selectedIndex]?.rows.length)
      scrollToColumn(match, false);
  }, [ids.join("\n")]);

  function reorder(column: Column, id: string, position: number) {
    const from = column.rows.indexOf(id);
    if (from === -1) return;
    const next = column.rows.filter((k) => k !== id);
    next.splice(Math.max(0, Math.min(position, next.length)), 0, id);

    const visible = new Set(next);
    const previous = order[column.id] ?? [];
    const all = [
      ...previous,
      ...overview.issues.map((issue) => issue.id).filter((key) => !previous.includes(key)),
    ];
    let i = 0;
    const updated = {
      ...order,
      [column.id]: all.map((key) => (visible.has(key) ? next[i++]! : key)).concat(next.slice(i)),
    };
    arrange(updated);
    saveBoardSetting(orderKey, JSON.stringify(updated));
    notify(
      id + " moved to position " + (next.indexOf(id) + 1) + ". Only your board order changed.",
    );
  }
  async function execute(id: string) {
    const item = items.get(id);
    const action = actionFor(item);
    if (!control || pending || !action || !item?.workItemId || item.version === undefined) return;
    busy(id);
    notify("");
    try {
      const queued = await control(action, item.workItemId, item.version);
      notify(
        queued
          ? "Request sent for " + id + "."
          : id + (action === "pause" ? " paused." : " resumed."),
      );
      const index = columns.findIndex((c) => c.id === destination(item, action));
      if (index >= 0) scrollToColumn(index);
    } catch (e) {
      notify(
        e instanceof Error
          ? e.message
          : "Could not update the issue. Open it to review the current state.",
      );
    } finally {
      busy("");
    }
  }
  function allowed(id: Lane) {
    return drag && (id === drag.lane || id === destinationLane);
  }
  function locate(e: DragEvent<HTMLElement>, column: Column) {
    if (!allowed(column.id)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const cards = e.currentTarget.querySelectorAll<HTMLElement>("[data-card]");
    const index = Array.from(cards).findIndex((el) => {
      const box = el.getBoundingClientRect();
      return e.clientY < box.top + box.height / 2;
    });
    const slot = index < 0 ? cards.length : index;
    if (target?.lane !== column.id || target.index !== slot) aim({ lane: column.id, index: slot });
  }
  function finish() {
    dragging(undefined);
    aim(undefined);
  }
  function drop(e: DragEvent<HTMLElement>, column: Column) {
    e.preventDefault();
    finish();
    if (!drag || !allowed(column.id)) return;
    if (column.id !== drag.lane) void execute(drag.id);
    else if (target?.lane === column.id) {
      const from = column.rows.indexOf(drag.id);
      const next = target.index - (target.index > from ? 1 : 0);
      if (next !== from) reorder(column, drag.id, next);
    }
  }

  return (
    <div className="kb-view">
      {message && (
        <div className="overview-notice" role="status">
          {message}
          <button type="button" aria-label="Dismiss update" onClick={() => notify("")}>
            <X size={14} />
          </button>
        </div>
      )}
      {match < 0 ? (
        <div className="kb-empty">
          <Inbox size={24} aria-hidden="true" />
          <h2>{empty ? "No issues yet" : "No matching work"}</h2>
          {empty ? (
            <p>
              {byProject
                ? "Delegate an issue to Paws from your tracker to see it here."
                : "Choose New work to start a task or add it to the backlog."}
            </p>
          ) : (
            <button type="button" className="btn" onClick={reset}>
              Clear filters
            </button>
          )}
        </div>
      ) : (
        <>
          {compact && (
            <nav className="kb-jump" aria-label="Jump to column">
              <button
                aria-label="Previous column"
                type="button"
                disabled={selectedIndex <= 0}
                onClick={() => scrollToColumn(selectedIndex - 1)}
              >
                <ChevronLeft size={16} />
              </button>
              <div>
                {columns.map(({ id, name, rows }, i) => (
                  <button
                    key={id}
                    type="button"
                    aria-label={name + ", " + rows.length + " issues"}
                    aria-pressed={selectedIndex === i}
                    onClick={() => scrollToColumn(i)}
                  >
                    <span>{name}</span>
                    <b>{rows.length}</b>
                  </button>
                ))}
              </div>
              <button
                aria-label="Next column"
                type="button"
                disabled={selectedIndex >= columns.length - 1}
                onClick={() => scrollToColumn(selectedIndex + 1)}
              >
                <ChevronRight size={16} />
              </button>
            </nav>
          )}
          <div
            className="kb-track"
            ref={rail}
            data-lanes={columns.length}
            data-dragging={!!drag || undefined}
          >
            {columns.map((column) => {
              const { id, name, rows } = column;
              const { icon: Icon, empty: hint } = lanes[id];
              const receives = destinationLane === id;
              const here = target?.lane === id;
              return (
                <section
                  className="kb-lane"
                  key={id}
                  data-lane={id}
                  data-current={columns[selectedIndex]?.id === id || undefined}
                  data-receives={receives || undefined}
                  data-over={(receives && here) || undefined}
                  data-unavailable={(drag && !allowed(id)) || undefined}
                  onDragOver={(e) => locate(e, column)}
                  onDragLeave={(e) => {
                    if (
                      here &&
                      (!(e.relatedTarget instanceof Node) ||
                        !e.currentTarget.contains(e.relatedTarget))
                    )
                      aim(undefined);
                  }}
                  onDrop={(e) => drop(e, column)}
                  aria-labelledby={"kb-" + id}
                >
                  <header>
                    <Icon size={16} aria-hidden="true" />
                    <h2 id={"kb-" + id}>{name}</h2>
                    <span>{rows.length}</span>
                  </header>
                  {receives && (
                    <p className="kb-drop">
                      {id === "paused" ? "Drop to pause" : "Drop to resume"} {drag?.id}
                    </p>
                  )}
                  {!rows.length && !receives && <p className="kb-hint">{hint}</p>}
                  {rows.map((key, i) => {
                    const item = items.get(key);
                    if (id === "backlog" && !item)
                      return (
                        <article className="kb-card" key={key} data-card={key} data-state="backlog">
                          {renderRow(key, active === key, undefined, pending)}
                        </article>
                      );
                    const action = actionFor(item);
                    const move = (delta: -1 | 1) => reorder(column, key, i + delta);
                    const draggable = !pending && (!!action || rows.length > 1);
                    return (
                      <article
                        className="kb-card"
                        key={key}
                        aria-label={key + " " + (item?.title ?? "")}
                        data-card={key}
                        data-means={item?.status.means}
                        data-pick={drag?.id === key || undefined}
                        data-insert={
                          !receives && here
                            ? target.index === i
                              ? "before"
                              : target.index === rows.length && i === rows.length - 1
                                ? "after"
                                : undefined
                            : undefined
                        }
                        draggable={draggable}
                        onDragStart={(e) => {
                          if (!draggable) {
                            e.preventDefault();
                            return;
                          }
                          e.dataTransfer.effectAllowed = "move";
                          e.dataTransfer.setData("text/plain", key);
                          dragging({ id: key, lane: id });
                        }}
                        onDragEnd={finish}
                        onKeyDown={(e) => {
                          if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
                          e.preventDefault();
                          const dir = e.key === "ArrowUp" ? -1 : 1;
                          if (i + dir >= 0 && i + dir < rows.length) move(dir);
                        }}
                      >
                        {renderRow(
                          key,
                          active === key,
                          action === "resume" ? () => execute(key) : undefined,
                          pending,
                        )}
                        <CardMenu
                          id={key}
                          action={action}
                          disabled={!!pending}
                          up={i > 0}
                          down={i < rows.length - 1}
                          move={move}
                          run={() => void execute(key)}
                        />
                      </article>
                    );
                  })}
                </section>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
