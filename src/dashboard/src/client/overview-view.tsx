import type { OverviewIssue, OverviewQuestion, OverviewResponse, SetupResponse } from "../contract";
import { safeHref } from "./format";
import { renderIntakeAlerts } from "./intake";
import { LINK_ASK_ACTIONS, LINK_ASK_ANCHORS } from "./link-ask";
import { renderPushOutages } from "./push-outage";
import { ArrowRight, BookMarked, ChevronDown, Plus, Search } from "lucide-react";
import { NEW_WORK_PANEL } from "./work-panel";
import { LANES, MEANING, laneOf, statusSearch, statusText, statusTime, type Lane } from "./meaning";
import { OverviewRail, workContext } from "./overview-rail";
import { routeHref } from "./route";
import { renderSetupChecklist } from "./setup-checklist";
import { compactDuration, itemAgeLine, mergedTimesSection } from "./state-times";
import { useState, type ReactNode } from "react";
import { FilterTab, GridRow, StatusGlyph, Toolbar } from "./ui/design";

type Next = {
  itemId: string;
  title: string;
  /* Invariant: What only the question says. The line of the work is its status. */
  asks?: string;
  searchDetail?: string | undefined;
  action: string;
  href: string;
};

function questionNext(question: OverviewQuestion, title: string): Next {
  const { itemId, linkAsk } = question;
  const review = linkAsk?.kind === "rounds" ? linkAsk.review : undefined;
  const asks = review?.failedRounds
    ? `${review.failedRounds} review round${review.failedRounds === 1 ? "" : "s"} failed · ${review.openFindings} open finding${review.openFindings === 1 ? "" : "s"}`
    : linkAsk?.kind === "rounds"
      ? linkAsk.title || question.title
      : linkAsk?.detail || linkAsk?.title || question.title;
  const anchor = linkAsk ? LINK_ASK_ANCHORS[linkAsk.kind] : "issue-questions";
  return {
    itemId,
    title,
    asks: question.undeliveredTo ? `Not delivered to ${question.undeliveredTo} · ${asks}` : asks,
    searchDetail: linkAsk?.detail,
    action: linkAsk ? LINK_ASK_ACTIONS[linkAsk.kind] : "Answer question",
    href: `${routeHref({ view: "issues", id: itemId })}#${anchor}`,
  };
}

/* Invariant: What this person can do next. The state of the work and its questions decide it, never its status. */
export function nextSteps(overview: OverviewResponse): Map<string, Next> {
  const asked = new Map(overview.questions.map((question) => [question.itemId, question]));
  const steps = new Map<string, Next>();
  for (const item of overview.issues) {
    const base = { itemId: item.id, title: item.title };
    const href = routeHref({ view: "issues", id: item.id });
    const question = asked.get(item.id);
    if (question) steps.set(item.id, questionNext(question, item.title));
    else if (item.workState === "paused")
      steps.set(item.id, { ...base, action: "Resume", href: `${href}#execution-controls` });
    else if (item.workState === "failed") steps.set(item.id, { ...base, action: "Retry", href });
    else if (item.status.act)
      steps.set(item.id, { ...base, action: item.status.act.label, href: item.status.act.href });
    else if (laneOf(item.status) === "needs")
      steps.set(item.id, { ...base, action: "Review issue", href });
  }
  for (const [itemId, question] of asked)
    if (!steps.has(itemId)) steps.set(itemId, questionNext(question, question.title));
  return steps;
}

const ENDED: ReadonlySet<Lane> = new Set(["done", "cancelled"]);
export type WorkGroup = { id: Lane; name: string; rows: string[] };
/* Invariant: Each piece of work is in the lane of its meaning. A question about work that isn't listed here needs you. */
export function workLanes(overview: OverviewResponse): WorkGroup[] {
  const listed = new Set(overview.issues.map(({ id }) => id));
  return LANES.map(([id, name]) => {
    const items = overview.issues.filter(({ status }) => laneOf(status) === id);
    if (ENDED.has(id))
      items.sort((a, b) => (b.status.since ?? "").localeCompare(a.status.since ?? ""));
    const loose = id === "needs" ? overview.questions.map(({ itemId }) => itemId) : [];
    return {
      ...{ id, name },
      rows: [
        ...new Set([...items.map((item) => item.id), ...loose.filter((one) => !listed.has(one))]),
      ],
    };
  });
}

export const workSearch = (item: OverviewIssue | undefined, next: Next | undefined) =>
  [
    ...[item?.id ?? next?.itemId, item?.title ?? next?.title, item?.project?.name],
    ...[item?.repository, next?.asks, next?.searchDetail, item && statusSearch(item.status)],
  ]
    .join(" ")
    .toLowerCase();

export function viewOverview(
  overview: OverviewResponse,
  setup: SetupResponse | null | undefined,
  markup: (html: string) => ReactNode,
  selection?: string,
) {
  const warnings = `${renderSetupChecklist(setup)}${renderPushOutages(overview)}${renderIntakeAlerts(overview)}`;
  return (
    <div className="overview-home">
      <Toolbar
        title="Overview"
        filters={
          <>
            <a className="overview-all" href={routeHref({ view: "issues", id: null })}>
              All issues
              <ArrowRight size={14} />
            </a>
            <button
              type="button"
              className="btn primary work-panel-open"
              popoverTarget={NEW_WORK_PANEL}
              data-panel-open={NEW_WORK_PANEL}
              aria-keyshortcuts="c"
              hidden
            >
              <Plus size={14} />
              New work
            </button>
          </>
        }
      />
      {warnings && <div className="overview-warnings">{markup(warnings)}</div>}
      <OverviewWork overview={overview} selection={selection} />
      {markup(mergedTimesSection(overview.mergedTimes ?? undefined))}
    </div>
  );
}

function OverviewWork({ overview, selection }: { overview: OverviewResponse; selection?: string }) {
  const [focused, focus] = useState("");
  const [filter, setFilter] = useState("all");
  const [query, search] = useState("");
  const [repo, scope] = useState("");
  const [closed, fold] = useState<string[]>([]);
  const next = nextSteps(overview);
  const items = new Map(overview.issues.map((item) => [item.id, item]));
  const term = query.trim().toLowerCase();
  const repositories = [
    ...new Set(overview.issues.flatMap((item) => item.repository ?? [])),
  ].sort();
  function matches(id: string) {
    const item = items.get(id);
    if (repo && item?.repository !== repo) return false;
    return !term || workSearch(item, next.get(id)).includes(term);
  }
  const groups = workLanes(overview).map((lane) => {
    const rows = lane.rows.filter(matches);
    return { ...lane, rows: ENDED.has(lane.id) ? rows.slice(0, 5) : rows };
  });
  const total = groups.reduce((sum, g) => sum + g.rows.length, 0);
  const visible = groups.filter((g) => (filter === "all" || filter === g.id) && g.rows.length);
  const ids = visible.flatMap((g) => (closed.includes(g.id) ? [] : g.rows));
  const selected = ids.includes(focused)
    ? focused
    : selection && ids.includes(selection)
      ? selection
      : ids[0];
  const empty = !overview.issues.length && !overview.questions.length;
  const quiet =
    filter === "all" && !query && !repo && groups.every((g) => ENDED.has(g.id) || !g.rows.length);
  function choose(id: string) {
    focus("");
    setFilter(id);
    fold([]);
  }
  return (
    <>
      <div className="overview-filters">
        <div className="ds-tabs" aria-label="Work status" role="group">
          <FilterTab
            label="All"
            count={total}
            active={filter === "all"}
            onClick={() => choose("all")}
          />
          {groups.map(({ id, name, rows }) => (
            <button
              type="button"
              className="ds-tab"
              key={id}
              aria-pressed={filter === id}
              onClick={() => choose(id)}
            >
              {name}
              <b
                className="ds-count"
                data-attention={(id === "needs" && rows.length > 0) || undefined}
                data-overview-count={id}
              >
                {rows.length}
              </b>
            </button>
          ))}
        </div>
        <div className="ds-filters">
          <label className="ds-filter-field">
            <Search aria-hidden="true" size={14} />
            <input
              type="search"
              placeholder="Search work…"
              aria-label="Search work"
              value={query}
              onChange={(event) => {
                if ("value" in event.target) search(String(event.target.value));
                fold([]);
              }}
            />
          </label>
          <label className="ds-filter-field">
            <BookMarked aria-hidden="true" size={14} />
            <select
              aria-label="Filter by repository"
              value={repo}
              onChange={(event) => {
                if ("value" in event.target) scope(String(event.target.value));
                fold([]);
              }}
            >
              <option value="">All repositories</option>
              {repo && !repositories.includes(repo) && <option value={repo}>{repo}</option>}
              {repositories.map((name) => (
                <option key={name}>{name}</option>
              ))}
            </select>
          </label>
        </div>
      </div>
      <div className="overview-layout">
        <div className="overview-work">
          {empty ? (
            <div className="empty">{EMPTY_ISSUES}</div>
          ) : !visible.length ? (
            <div className="empty">
              No matching work.
              <div>
                <button
                  className="btn"
                  onClick={() => {
                    scope("");
                    search("");
                    choose("all");
                  }}
                >
                  Clear filters
                </button>
              </div>
            </div>
          ) : (
            quiet && (
              <p className="overview-quiet">
                Nothing needs you, and no work is running or waiting.
              </p>
            )
          )}
          {visible.map(({ id, name, rows }) => {
            const collapsed = closed.includes(id);
            return (
              <section key={id} aria-labelledby={`${id}-heading`}>
                <h2 className="ds-group" id={`${id}-heading`}>
                  <button
                    type="button"
                    aria-expanded={!collapsed}
                    onClick={() =>
                      fold((current) =>
                        collapsed ? current.filter((key) => key !== id) : [...current, id],
                      )
                    }
                  >
                    <ChevronDown size={15} aria-hidden="true" />
                    {name}
                    <span className="ds-count">{rows.length}</span>
                  </button>
                </h2>
                {!collapsed &&
                  rows.map((key) =>
                    overviewRow(
                      key,
                      items.get(key),
                      next.get(key),
                      key === selected,
                      overview.generatedAt,
                      focus,
                      undefined,
                      "",
                    ),
                  )}
              </section>
            );
          })}
        </div>
        <OverviewRail overview={overview} />
      </div>
    </>
  );
}

export function overviewRow(
  id: string,
  item: OverviewIssue | undefined,
  next: Next | undefined,
  selected: boolean,
  now: string,
  focus: (id: string) => void,
  control: ((item: OverviewIssue) => Promise<void>) | undefined,
  pending: string,
) {
  const href = item ? routeHref({ view: "issues", id }) : next!.href;
  const title = item?.title ?? next!.title;
  const status = item?.status;
  const means = status?.means ?? "person";
  const detail = status ? statusText(status) : next!.asks;
  const time = status && statusTime(status, now);
  const age = compactDuration(Date.parse(now) - Date.parse(status?.since ?? ""));
  const ageDetail = [time, item && itemAgeLine(item)].filter(Boolean).join(" · ");
  const context = item && workContext(item);
  const blocker =
    item?.state === "queued" &&
    (item.held?.reason === "blocked" ? item.held.blockers[0] : item.blockers[0]);
  const ci = item?.state === "merge_queue" && item.pr && safeHref(item.pr.url);
  const open = ci
    ? "View CI"
    : blocker
      ? "Blocker"
      : item?.state === "verifying"
        ? "View checks"
        : item?.state === "completed"
          ? "View result"
          : "Open";
  const target = ci
    ? ci.replace(/\/$/, "") + "/checks"
    : blocker
      ? routeHref({ view: "issues", id: blocker })
      : item?.state === "verifying"
        ? href + "#issue-closeout"
        : href;
  const answer = next?.action === "Answer question";
  const press = next?.action === "Resume" || next?.action === "Retry" ? next.action : undefined;
  return (
    <GridRow key={id} selected={selected} className="overview-grid">
      <StatusGlyph state={means} glyphOnly />
      <a className="overview-id" data-overview-open={id} href={href} onFocus={() => focus(id)}>
        {id}
      </a>
      <a className="overview-title" href={href} tabIndex={-1} title={title}>
        <span>{title}</span>
        {context && <small>{context}</small>}
      </a>
      <span
        className={`overview-detail${MEANING[means].lane === "needs" ? " overview-wait" : ""}`}
        title={[detail, time].filter(Boolean).join(" · ")}
      >
        {detail}
      </span>
      <span className="overview-action">
        {press && item?.workItemId && item.version !== undefined && control ? (
          <button
            type="button"
            className="overview-wait-link"
            disabled={!!pending}
            onClick={() => void control(item)}
            aria-label={`${press}: ${id}`}
          >
            {pending === id ? (press === "Resume" ? "Resuming…" : "Retrying…") : press}
          </button>
        ) : next ? (
          <a
            className="overview-wait-link"
            href={next.href}
            aria-label={`${next.action}: ${id}`}
            data-overview-answer={answer ? "" : undefined}
          >
            {answer ? "Answer" : (press ?? "Review")}
            {answer && <ArrowRight size={14} aria-hidden="true" />}
          </a>
        ) : (
          <a
            href={target}
            aria-label={`${open} ${id}`}
            target={ci ? "_blank" : undefined}
            rel={ci ? "noopener noreferrer" : undefined}
          >
            {open}
          </a>
        )}
      </span>
      <span className="overview-age" title={ageDetail}>
        {age}
      </span>
    </GridRow>
  );
}

export const EMPTY_ISSUES = "No issues yet. Use New work to start a task or save it for later.";
