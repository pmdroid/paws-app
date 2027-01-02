import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import {
  ArrowLeft,
  ArrowUpRight,
  Bot,
  BriefcaseBusiness,
  CheckCheck,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  Circle,
  CircleCheck,
  CircleHelp,
  Inbox as Tray,
  Mail,
  MailOpen,
  MessageCircleQuestion,
  PauseCircle,
  CircleSlash,
  CircleX,
  Clock,
  GitBranch,
  GitMerge,
  GitPullRequest,
  UserRound,
  UserRoundCheck,
  type LucideIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { GuideLauncher, hasGuide } from "./onboarding";
import { renderSetupChecklist } from "./setup-checklist";
import { pastAgentName } from "./agents";
import {
  type IssueDetailResponse,
  type LinkAskKind,
  type Means,
  type OverviewIssue,
  type OverviewQuestion,
  type OverviewResponse,
  type SetupResponse,
  issuePath,
  parseIssueDetailResponse,
} from "../contract";
import { routeHref, routePath } from "./route";
import { MEANING, laneOf, statusText, type Tone } from "./meaning";
import { journalCaught } from "../journal";
import { themedMarkup } from "./theme";
import { boardSetting, saveBoardSetting } from "./board-view";
import type { ViewStatus } from "./issue-tracker";

type Filter = "all" | "unread" | "needs";
const ICONS: Record<Means, LucideIcon> = {
  ...{ not_started: Circle, waiting: Clock, working: Bot, person: CircleAlert },
  ...{ paused: PauseCircle, failed: CircleX, done: CircleCheck, cancelled: CircleSlash },
  unknown: CircleHelp,
};
const TONES: Record<Tone, "attention" | "blocked" | "active" | "done" | "muted"> = {
  ...({ warn: "attention", bad: "blocked", accent: "active" } as const),
  ...({ ok: "done", mute: "muted" } as const),
};
const mobile = "(max-width: 760px)";
function related(ids: string[], overview: OverviewResponse) {
  return ids.flatMap((id) => {
    const row = overview.issues.find((r) => r.id === id);
    return row ? [{ id, title: row.title }] : [];
  });
}

const EVENTS = {
  ...({ question: ["Question", MessageCircleQuestion, "attention"] } as const),
  ...({ approval: ["Approval", MessageCircleQuestion, "attention"] } as const),
  ...({ pull: ["Pull request", GitPullRequest, "active"] } as const),
  ...({ merged: ["Merged", GitMerge, "done"] } as const),
  ...({ completed: ["Completed", CircleCheck, "done"] } as const),
  ...({ closed: ["Closed", CircleSlash, "muted"] } as const),
};
const APPROVALS: readonly LinkAskKind[] = ["bypass", "screenshots", "risk", "rule"];

type Entry = {
  event: string;
  look: readonly [string, LucideIcon, (typeof TONES)[Tone]];
  at: string | null | undefined;
  preview: string;
  needs: boolean;
};
/* Invariant: What the inbox may say about an issue, the most important first. Nothing else lists it, moves it or makes it unread. */
function entriesOf(item: OverviewIssue, request: OverviewQuestion | undefined): Entry[] {
  const { status, inbox } = item;
  const entries: Entry[] = [];
  if (request) {
    const { id, title, undeliveredTo, askedAt, linkAsk } = request;
    entries.push({
      event: `question:${id}`,
      look: EVENTS[linkAsk && APPROVALS.includes(linkAsk.kind) ? "approval" : "question"],
      at: askedAt,
      preview: undeliveredTo ? `Not delivered to ${undeliveredTo} · ${title}` : title,
      needs: true,
    });
  } else if (laneOf(status) === "needs") {
    const { means, code, step, since } = status;
    entries.push({
      event: ["needs", code, step?.run, step?.id, since].join(":"),
      look: [MEANING[means].label, ICONS[means], TONES[MEANING[means].tone]],
      at: since,
      preview: statusText(status),
      needs: true,
    });
  }
  if (inbox)
    entries.push({
      event: `${inbox.kind}:${inbox.id}`,
      ...{ look: EVENTS[inbox.kind], at: inbox.at, preview: inbox.text, needs: false },
    });
  return entries;
}

export function conversations(overview: OverviewResponse) {
  const requests = new Map(overview.questions.map((q) => [q.itemId, q]));
  return overview.issues
    .flatMap((item) => {
      const entries = entriesOf(item, requests.get(item.id));
      const [entry] = entries;
      if (!entry) return [];
      const [label, Icon, tone] = entry.look;
      const elapsed = Math.max(
        0,
        Math.floor(
          (Date.parse(overview.generatedAt) - Date.parse(entry.at || overview.generatedAt)) / 60000,
        ),
      );
      const age =
        elapsed < 1
          ? "Now"
          : elapsed < 60
            ? elapsed + "m"
            : elapsed < 1440
              ? Math.floor(elapsed / 60) + "h"
              : Math.floor(elapsed / 1440) + "d";
      return [
        {
          id: item.id,
          title: item.title,
          repo: item.repository,
          status: statusText(item.status),
          means: item.status.means,
          blockedBy: related(item.blockers, overview),
          preview: entry.preview,
          Icon,
          tone,
          label,
          needs: entry.needs,
          age,
          elapsed,
          signature: entry.event,
          events: entries.map(({ event }) => event),
        },
      ];
    })
    .sort((a, b) => Number(b.needs) - Number(a.needs) || a.elapsed - b.elapsed);
}
type Thread = ReturnType<typeof conversations>[number];
function contextOf(thread: Thread, detail: IssueDetailResponse, overview: OverviewResponse) {
  const description = detail.request?.description?.trim() || "";
  const source = description.split("\n\n", 1)[0] || "";
  const reference =
    !!thread.repo &&
    source.startsWith(thread.repo + "#") &&
    /^\d+$/.test(source.slice(thread.repo.length + 1));
  return {
    ...thread,
    repo: reference ? source : thread.repo,
    description: reference ? description.slice(source.length).trimStart() : description,
    criteria: detail.request?.acceptanceCriteria,
    assignee: detail.issue.assignee || "Unassigned",
    owner: detail.issue.owner,
    project: detail.issue.project?.name,
    agent: pastAgentName(detail.runs[0]?.agent || detail.issue.agent),
    blockedBy: related(detail.issue.blockers, overview),
    blocks: related(detail.blocks, overview),
  };
}
type Context = ReturnType<typeof contextOf>;

function Fact({
  icon: Icon,
  label,
  children,
}: {
  icon: LucideIcon;
  label: string;
  children: ReactNode;
}) {
  return (
    <div>
      <dt>
        <Icon size={14} aria-hidden />
        {label}
      </dt>
      <dd>{children}</dd>
    </div>
  );
}

function IssueLinks({ issues }: { issues: Context["blocks"] }) {
  return (
    <span className="inbox-relations">
      {issues.map(({ id, title }) => (
        <a key={id} href={routeHref({ view: "issues", id })} title={title} aria-description={title}>
          {id}
          <ArrowUpRight size={12} aria-hidden />
        </a>
      ))}
    </span>
  );
}

function IssueContext({ thread }: { thread: Context }) {
  return (
    <div className="inbox-context">
      <h2>
        <a href={routeHref({ view: "issues", id: thread.id })}>{thread.title}</a>
      </h2>
      <dl className="inbox-facts" data-tone={thread.tone}>
        <Fact label="Status" icon={ICONS[thread.means]}>
          {thread.status}
        </Fact>
        <Fact label="Assignee" icon={UserRoundCheck}>
          {thread.assignee}
        </Fact>
        {!!thread.blockedBy.length && (
          <Fact label="Blocked by" icon={CircleSlash}>
            <IssueLinks issues={thread.blockedBy} />
          </Fact>
        )}
        {!!thread.blocks.length && (
          <Fact label="Blocks" icon={GitBranch}>
            <IssueLinks issues={thread.blocks} />
          </Fact>
        )}
        {thread.owner && (
          <Fact label="Owner" icon={UserRound}>
            {thread.owner}
          </Fact>
        )}
        {thread.project && (
          <Fact label="Project" icon={BriefcaseBusiness}>
            {thread.project}
          </Fact>
        )}
        {thread.agent && (
          <Fact label="Agent" icon={Bot}>
            {thread.agent}
          </Fact>
        )}
      </dl>
      <div className="inbox-request">
        <p className="inbox-description">{thread.description || "No description provided."}</p>
        {thread.criteria && (
          <div className="inbox-criteria">
            <h3>Acceptance criteria</h3>
            <ul>
              {thread.criteria
                .split(/\r?\n/)
                .filter((line) => line.trim())
                .map((line, index) => (
                  <li key={index}>{line.replace(/^[-*•]\s+/, "")}</li>
                ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}

/* Why: Each issue keeps all the events that were there when it was read. An answered question then leaves its pull request read. */
type Read = Record<string, string[]>;
export const isUnread = (read: Read, { id, signature }: Pick<Thread, "id" | "signature">) =>
  !read[id]?.includes(signature);

function readPositions(): Read {
  try {
    const stored: unknown = JSON.parse(boardSetting("paws.inbox.read") ?? "{}");
    if (stored && typeof stored === "object")
      return Object.fromEntries(
        Object.entries(stored).filter(([, value]) => Array.isArray(value)),
      ) as Read;
  } catch (error) {
    journalCaught(error, "inbox.positions", null);
  }
  return {};
}
export function Inbox({
  overview,
  setup,
  search,
  navigate,
  summary,
  renderConversation,
  seen,
}: {
  overview: OverviewResponse;
  setup: SetupResponse | null | undefined;
  search: string;
  navigate: (url: string, replace?: boolean) => void;
  summary: (value: ViewStatus) => void;
  renderConversation: (detail: IssueDetailResponse) => string;
  seen: (id: string) => void;
}) {
  const checklist = hasGuide() ? "" : renderSetupChecklist(setup);
  const threads = useMemo(() => conversations(overview), [overview]);
  const [filter, setFilter] = useState<Filter>("all");
  const [small, narrow] = useState(() => matchMedia(mobile).matches);
  const requested = new URLSearchParams(search).get("thread");
  const list = useRef<HTMLDivElement>(null);
  const [loaded, setLoaded] = useState<IssueDetailResponse>();
  const [error, setError] = useState("");
  const [retry, reload] = useState(0);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const detailsToggle = useRef<HTMLButtonElement>(null);
  const toggleLabel = detailsOpen ? "Collapse issue details" : "Expand issue details";
  function dismissDetails() {
    setDetailsOpen(false);
    detailsToggle.current?.focus({ preventScroll: true });
  }
  const [read, setRead] = useState(readPositions);
  function record(next: Read) {
    const visible = Object.fromEntries(
      threads.flatMap(({ id }) => (next[id]?.length ? [[id, next[id]]] : [])),
    );
    setRead(visible);
    saveBoardSetting("paws.inbox.read", JSON.stringify(visible));
  }
  function mark(thread: Thread, unread: boolean) {
    record({ ...read, [thread.id]: unread ? thread.events : thread.events.slice(1) });
  }
  const unread = (thread: Thread) => isUnread(read, thread);
  const items = threads.filter(
    (t) => t.id === requested || filter === "all" || (filter === "needs" ? t.needs : unread(t)),
  );
  const active =
    items.find((t) => t.id === requested) || (!small && filter !== "unread" ? items[0] : undefined);
  useLayoutEffect(() => setDetailsOpen(false), [active?.id, filter]);
  const count = threads.filter(unread).length;
  const needs = threads.filter((t) => t.needs).length;
  useLayoutEffect(
    () =>
      summary(
        needs
          ? {
              tone: "warn",
              label: needs + (needs === 1 ? " needs you" : " need you"),
              detail: count + " unread",
            }
          : count
            ? { tone: "accent", label: count + " unread" }
            : { tone: "ok", label: "All caught up" },
      ),
    [needs, count, summary],
  );
  function select(t: Thread) {
    navigate("/?thread=" + encodeURIComponent(t.id), !small || !!requested);
  }
  function close() {
    navigate("/", true);
  }
  useEffect(() => {
    const query = matchMedia(mobile);
    const update = () => narrow(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  const id = active?.id;
  const signature = active?.signature;
  const detail = loaded?.issue.id === id ? loaded : undefined;
  const context = active && detail ? contextOf(active, detail, overview) : undefined;
  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    setError("");
    void (async () => {
      try {
        const response = await fetch(issuePath(id), {
          signal: controller.signal,
          cache: "no-store",
        });
        if (!response.ok) throw new Error("Issue is unavailable");
        const result = parseIssueDetailResponse(await response.json());
        if (!result.ok || result.response.issue.id !== id) throw new Error("Unexpected issue");
        if (controller.signal.aborted) return;
        setLoaded(result.response);
        if (result.response.costItemId) seen(result.response.costItemId);
      } catch (cause) {
        if (controller.signal.aborted) return;
        journalCaught(cause, "inbox.detail", id);
        setLoaded(undefined);
        setError(id);
      }
    })();
    return () => controller.abort();
  }, [id, overview, retry]);
  useEffect(() => {
    if (active && detail && unread(active)) mark(active, true);
  }, [id, signature, !!detail]);
  const transcript = detail ? renderConversation(detail) : "";
  useLayoutEffect(() => {
    function keys(e: KeyboardEvent) {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        e.altKey ||
        e.ctrlKey ||
        e.metaKey ||
        document.querySelector('[role="dialog"],dialog[open]') ||
        (e.target instanceof Element &&
          e.target.closest("textarea,input,select,[contenteditable=true]"))
      )
        return;
      const key = e.key;
      if (key === "Escape" && active) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (detailsOpen) dismissDetails();
        else if (small) close();
        else list.current?.querySelector<HTMLElement>("[aria-current]")?.focus();
        return;
      }
      if ((key === "j" || key === "k") && items.length) {
        e.preventDefault();
        e.stopImmediatePropagation();
        const i = active ? items.indexOf(active) : -1;
        const next = items[Math.min(items.length - 1, Math.max(0, i + (key === "j" ? 1 : -1)))];
        if (!next) return;
        select(next);
        list.current
          ?.querySelector<HTMLElement>('[data-thread="' + CSS.escape(next.id) + '"]')
          ?.scrollIntoView({ block: "nearest" });
      } else if (
        key === "Enter" &&
        active &&
        !(e.target instanceof Element && e.target.closest("button,a,summary,[role=button]"))
      ) {
        e.preventDefault();
        e.stopImmediatePropagation();
        navigate(routePath({ view: "issues", id: active.id }));
      }
    }
    window.addEventListener("keydown", keys, true);
    return () => window.removeEventListener("keydown", keys, true);
  });
  const filters = [
    ["all", "All", threads.length],
    ["unread", "Unread", count],
    ["needs", "Needs you", needs],
  ] as const;
  return (
    <div className="inbox" data-route="overview" data-open={!!active}>
      <div className="inbox-split">
        <h1 className="sr-only">Overview</h1>
        <section className="inbox-list" aria-label="Inbox">
          <div className="inbox-controls">
            <div className="inbox-tabs" role="group" aria-label="Filter notifications">
              {filters.map(([tab, name, n]) => (
                <button
                  key={tab}
                  type="button"
                  aria-pressed={filter === tab}
                  onClick={() => {
                    setFilter(tab);
                    close();
                  }}
                >
                  {name}
                  <span>{n}</span>
                </button>
              ))}
            </div>
            <button
              type="button"
              className="inbox-icon"
              disabled={!count}
              title="Mark all as read"
              aria-label="Mark all as read"
              onClick={() => {
                record(Object.fromEntries(threads.map((t) => [t.id, t.events])));
                if (filter === "unread") close();
              }}
            >
              <CheckCheck size={17} />
            </button>
          </div>
          <div ref={list} className="inbox-items">
            {hasGuide() && (
              <div className="inbox-setup">
                <GuideLauncher />
              </div>
            )}
            {checklist && <div className="inbox-setup">{themedMarkup(checklist)}</div>}
            {items.map((t) => (
              <button
                key={t.id}
                type="button"
                data-thread={t.id}
                className="inbox-item"
                data-tone={t.tone}
                data-unread={unread(t)}
                aria-current={active?.id === t.id ? "true" : undefined}
                onClick={() => select(t)}
              >
                <span className="inbox-subject">
                  <t.Icon size={15} aria-hidden />
                  <span>{t.label}</span>
                  <code>{t.id}</code>
                  <small>{t.age}</small>
                  {unread(t) && <i aria-label="Unread" role="img" />}
                </span>
                <strong>{t.title}</strong>
                <span className="inbox-snippet">{t.preview}</span>
              </button>
            ))}
            {!items.length && (
              <div className="inbox-empty">
                <Tray size={24} />
                <h2>
                  {!threads.length
                    ? "Nothing new"
                    : filter === "unread"
                      ? "All caught up"
                      : "Nothing needs your input"}
                </h2>
                {threads.length ? (
                  <button onClick={() => setFilter("all")}>Show all</button>
                ) : (
                  <a href={routeHref({ view: "issues", id: null })}>Open Issues</a>
                )}
              </div>
            )}
          </div>
        </section>
        {active ? (
          <section className="inbox-reader" aria-label="Issue conversation">
            <div className="inbox-transcript-pane" inert={detailsOpen}>
              {small && (
                <button
                  type="button"
                  className="inbox-back"
                  aria-label="Back to inbox"
                  onClick={close}
                >
                  <ArrowLeft size={16} /> Inbox
                </button>
              )}
              {error === active.id ? (
                <div className="inbox-notice" role="alert">
                  Could not load the issue.{" "}
                  <button type="button" onClick={() => reload((n) => n + 1)}>
                    Retry
                  </button>
                </div>
              ) : !detail ? (
                <div className="inbox-notice" role="status">
                  Loading conversation…
                </div>
              ) : !transcript ? (
                <div className="inbox-notice">
                  <active.Icon size={17} />
                  <div>
                    <strong>Paws</strong>
                    <p>{active.preview}</p>
                    <IssueLinks issues={active.blockedBy} />
                  </div>
                </div>
              ) : (
                <div key={active.id} className="inbox-native">
                  <div className="issue-page issue-layout" data-issue-view="simple">
                    <div className="issue-grid">
                      <div className="issue-document issue-mode-document">
                        <div className="issue-main">{themedMarkup(transcript)}</div>
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
            {detailsOpen && (
              <button
                type="button"
                className="inbox-dismiss"
                tabIndex={-1}
                aria-label="Dismiss issue details"
                onClick={dismissDetails}
              />
            )}
            <footer
              key={"details-" + active.id}
              className="inbox-details"
              data-expanded={detailsOpen}
              aria-label="Issue details"
            >
              <div className="inbox-head">
                <button
                  type="button"
                  className="inbox-meta"
                  ref={detailsToggle}
                  aria-expanded={detailsOpen}
                  aria-controls="inbox-details-body"
                  aria-label={toggleLabel}
                  aria-description={[active.id, active.title, detailsOpen && context?.repo]
                    .filter(Boolean)
                    .join(" · ")}
                  title={toggleLabel}
                  onClick={() => setDetailsOpen(!detailsOpen)}
                >
                  {detailsOpen ? <ChevronDown size={16} /> : <ChevronUp size={16} />}
                  <code>{active.id}</code>
                  {detailsOpen ? (
                    context?.repo &&
                    context.repo !== "Unassigned" && (
                      <span title={context.repo}>{context.repo}</span>
                    )
                  ) : (
                    <span>{active.title}</span>
                  )}
                </button>
                <button
                  className="inbox-icon"
                  type="button"
                  aria-label={unread(active) ? "Mark as read" : "Mark as unread"}
                  title={unread(active) ? "Mark as read" : "Mark as unread"}
                  onClick={() => mark(active, unread(active))}
                >
                  {unread(active) ? <MailOpen size={16} /> : <Mail size={16} />}
                </button>
                <a
                  className="inbox-icon"
                  href={routeHref({ view: "issues", id: active.id })}
                  title="Open full issue"
                  aria-label="Open full issue"
                >
                  <ArrowUpRight size={18} />
                </a>
              </div>
              <div
                key={detailsOpen ? "open" : "closed"}
                id="inbox-details-body"
                hidden={!detailsOpen}
              >
                {detailsOpen && context && <IssueContext thread={context} />}
              </div>
            </footer>
          </section>
        ) : (
          <div className="inbox-placeholder">
            {items.length > 0 && (
              <>
                <Tray size={26} />
                Select a conversation
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
