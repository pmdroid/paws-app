import type { OverviewIssue, OverviewResponse, SetupResponse } from "../contract";
import { phaseLine, phaseTiming } from "./current-phase";
import { doingLabel } from "./doing";
import { itemLabel, queueLine, safeHref, waitReason } from "./format";
import { renderIntakeAlerts } from "./intake";
import { LINK_ASK_ACTIONS, LINK_ASK_ANCHORS } from "./link-ask";
import { renderPushOutages } from "./push-outage";
import { ArrowRight, BookMarked, ChevronDown, Plus, Search } from "lucide-react";
import { NEW_WORK_PANEL } from "./work-panel";
import { OverviewRail, workContext, type OverviewTools } from "./overview-rail";
import { routeHref } from "./route";
import { renderSetupChecklist } from "./setup-checklist";
import { compactDuration, itemAgeLine, mergedTimesSection } from "./state-times";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { FilterTab, GridRow, StatusGlyph, Toolbar } from "./ui/design";

type NeedsYou = {
  itemId: string;
  title: string;
  reason: string;
  action: string;
  href: string;
};

function needsYou(overview: OverviewResponse): Map<string, NeedsYou> {
  const attention = overview.issues.flatMap((item): NeedsYou[] => {
    const run = item.run;
    const question = overview.questions.find((entry) => entry.itemId === item.id);
    if (question?.linkAsk)
      return [
        {
          itemId: item.id,
          title: item.title,
          reason: question.linkAsk.detail || question.linkAsk.title,
          action: LINK_ASK_ACTIONS[question.linkAsk.kind],
          href: `${routeHref({ view: "issues", id: item.id })}#${LINK_ASK_ANCHORS[question.linkAsk.kind]}`,
        },
      ];
    if (question)
      return [
        {
          itemId: item.id,
          title: item.title,
          reason: question.title,
          action: "Answer question",
          href: `${routeHref({ view: "issues", id: question.itemId })}#issue-questions`,
        },
      ];
    const href = routeHref({ view: "issues", id: item.id });
    if (item.workState === "paused") {
      const actor = item.timeline?.findLast(
        (entry) => entry.to === "paused" && entry.from !== "paused",
      )?.actor;
      return [
        {
          itemId: item.id,
          title: item.title,
          reason: actor ? `Paused by ${actor}` : "Paused",
          action: "Resume",
          href: `${href}#execution-controls`,
        },
      ];
    }
    if (item.workState === "failed") {
      const error = item.timeline
        ?.findLast((event) => event.to === "failed" && event.from !== "failed")
        ?.reason?.trim()
        .split(/[\r\n]/, 1)[0]
        ?.trim();
      return [
        {
          itemId: item.id,
          title: item.title,
          reason: error ? `Failed: ${error}` : "Failed",
          action: "Retry",
          href,
        },
      ];
    }
    if (DONE_STATES.includes(item.state)) return [];
    const stopped = item.state === "awaiting_input" || item.state === "needs_human";
    const verdict = stopped ? item.verdict : null;
    const blocker =
      item.doing?.question ||
      (item.blockers.length ? `Blocked by ${item.blockers.join(", ")}` : null);
    const reason =
      verdict?.decision === "exhausted"
        ? ["Closeout exhausted", verdict.failingCheck].filter(Boolean).join(" · ")
        : verdict?.decision === "blocked"
          ? ["Closeout blocked", verdict.failingCheck || blocker].filter(Boolean).join(" · ")
          : stopped || run?.state === "awaiting_input"
            ? blocker ||
              (item.state === "needs_human"
                ? "Work stopped and needs a person"
                : "Waiting for your input")
            : run?.state === "paused"
              ? "This issue is paused."
              : null;
    return reason
      ? [
          {
            itemId: item.id,
            title: item.title,
            reason,
            action: "Review issue",
            href,
          },
        ]
      : [];
  });
  const needs = new Map(attention.map((entry) => [entry.itemId, entry]));
  const visible = new Set(overview.issues.map((item) => item.id));
  for (const question of overview.questions) {
    if (visible.has(question.itemId) || needs.has(question.itemId)) continue;
    needs.set(question.itemId, {
      itemId: question.itemId,
      title: question.title,
      reason: question.linkAsk?.detail || question.title,
      action: question.linkAsk ? LINK_ASK_ACTIONS[question.linkAsk.kind] : "Answer question",
      href: question.linkAsk
        ? `${routeHref({ view: "issues", id: question.itemId })}#${LINK_ASK_ANCHORS[question.linkAsk.kind]}`
        : `${routeHref({ view: "issues", id: question.itemId })}#issue-questions`,
    });
  }
  return needs;
}

const DONE_STATES: readonly string[] = ["merged", "completed", "stopped"];
function statusDetail(item: OverviewIssue): string {
  const pr = item.pr ? `#${item.pr.number}` : "";
  if (item.state === "merged") return pr ? `Merged ${pr}` : "Merged";
  if (item.state === "merge_queue") {
    const ahead = item.mergeQueue?.ahead;
    const detail =
      item.mergePhase === "ci"
        ? item.ciWait
          ? `CI ${item.ciWait.passed} of ${item.ciWait.total} checks`
          : "Waiting for CI"
        : ahead
          ? `behind ${ahead}`
          : (item.mergeDetail ?? "Waiting to merge");
    return [pr, detail].filter(Boolean).join(" · ");
  }
  if (item.doing?.stalled)
    return `Stalled: ${doingLabel(item) ?? "no live work and no change for 30 min"}`;
  if (item.state === "verifying" && item.verdict?.attempt && item.verdict.maxAttempts)
    return `Closeout round ${item.verdict.attempt} of ${item.verdict.maxAttempts}`;
  if (item.queue && item.state === "queued" && !item.held && !item.blockers.length)
    return queueLine(item.queue);
  if (item.state === "queued" && item.held?.reason === "blocked" && item.held.blockers.length)
    return `Blocked by ${item.held.blockers.join(", ")}`;
  return waitReason(item) ?? doingLabel(item) ?? itemLabel(item.state);
}

function finishedAt(item: OverviewIssue): string {
  return (
    item.timeline?.findLast((event) => event.to === item.state || event.to === "cancelled")?.at ??
    item.stateTimes?.until ??
    ""
  );
}

export function viewOverview(
  overview: OverviewResponse,
  setup: SetupResponse | null | undefined,
  markup: (html: string) => ReactNode,
  selection?: string,
  tools?: OverviewTools,
) {
  const helperNotice =
    setup?.role === "admin" && setup.helperKey === false
      ? '<p class="muted">New requests default to code. Choose a mode in New work or <a href="/workspace/agents#helper-settings">add a helper key</a> for automatic selection.</p>'
      : "";
  const warnings = `${renderSetupChecklist(setup)}${helperNotice}${renderPushOutages(overview)}${renderIntakeAlerts(overview)}`;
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
      <OverviewWork
        overview={overview}
        selection={selection}
        tools={tools}
        linear={setup?.linear}
      />
      {markup(mergedTimesSection(overview.mergedTimes ?? undefined))}
    </div>
  );
}

function OverviewWork({
  overview,
  selection,
  tools,
  linear,
}: {
  overview: OverviewResponse;
  selection?: string;
  tools?: OverviewTools;
  linear?: boolean;
}) {
  const [pending, setPending] = useState("");
  const [notice, notify] = useState("");
  const [focused, focus] = useState("");
  async function control(item: OverviewIssue) {
    if (!tools?.control || !item.workItemId || item.version === undefined || pending) return;
    setPending(item.id);
    notify("");
    try {
      const retry = item.workState === "failed";
      const queued = await tools.control(
        retry ? "restart_failed" : "resume",
        item.workItemId,
        item.version,
      );
      notify(
        queued
          ? `${retry ? "Retry" : "Resume"} requested for ${item.id}.`
          : retry
            ? `${item.id} queued for retry.`
            : `${item.id} resumed.`,
      );
    } catch (error) {
      notify(error instanceof Error ? error.message : "Could not restart the item. Try again.");
    } finally {
      setPending("");
    }
  }
  const [filter, setFilter] = useState("all");
  const [query, search] = useState("");
  const [repo, scope] = useState("");
  const [closed, fold] = useState<string[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const focusSearch = tools?.focusSearch;
  useEffect(() => focusSearch?.(input.current), [focusSearch]);
  const needs = needsYou(overview);
  const items = new Map(overview.issues.map((item) => [item.id, item]));
  const open = overview.issues.filter((item) => !needs.has(item.id));
  const merge = overview.issues.filter((item) => item.state === "merge_queue");
  const queued = open.filter((item) => item.state === "queued");
  const flight = open.filter((item) => item.state === "running" || item.state === "verifying");
  const finished = open
    .filter((item) => DONE_STATES.includes(item.state))
    .sort((left, right) => finishedAt(right).localeCompare(finishedAt(left)))
    .slice(0, 5);
  const attentionIds = [...needs.keys()].filter((id) => items.get(id)?.state !== "merge_queue");
  const term = query.trim().toLowerCase();
  const repositories = [
    ...new Set(overview.issues.flatMap((item) => item.repository ?? [])),
  ].sort();
  function matches(id: string) {
    const item = items.get(id);
    if (repo && item?.repository !== repo) return false;
    if (!term) return true;
    const need = needs.get(id);
    return [
      id,
      item?.title,
      item?.project?.name,
      item?.repository,
      item?.mode,
      item?.currentPhase?.text,
      need?.title,
      need?.reason,
      item && statusDetail(item),
    ]
      .join(" ")
      .toLowerCase()
      .includes(term);
  }
  const groups = (
    [
      ["attention", "Needs you", attentionIds],
      ["flight", "In flight", flight.map((item) => item.id)],
      ["merge", "Merge queue", merge.map((item) => item.id)],
      ["queued", "Queued", queued.map((item) => item.id)],
      ["merged", "Finished", finished.map((item) => item.id)],
    ] as const
  ).map(([id, name, rows]) => ({ id, name, rows: rows.filter(matches) }));
  const total = groups.reduce((sum, g) => sum + g.rows.length, 0);
  const visible = groups.filter((g) => (filter === "all" || filter === g.id) && g.rows.length);
  const ids = visible.flatMap((g) => (closed.includes(g.id) ? [] : g.rows));
  const selected = ids.includes(focused)
    ? focused
    : selection && ids.includes(selection)
      ? selection
      : ids[0];
  const empty = !overview.issues.length && !overview.questions.length;
  const quiet = filter === "all" && !query && !repo && total === finished.length;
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
                data-attention={(id === "attention" && rows.length > 0) || undefined}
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
              ref={input}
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
      {notice && (
        <div className="overview-notice" role="status">
          {notice}
          <button type="button" onClick={() => notify("")}>
            Dismiss
          </button>
        </div>
      )}
      <div className="overview-layout">
        <div className="overview-work">
          {empty ? (
            <div className="empty">
              {linear === false
                ? "No issues yet. Use New work to start a task or save it for later."
                : EMPTY_ISSUES}
            </div>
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
                      needs.get(key),
                      key === selected,
                      overview.generatedAt,
                      focus,
                      tools?.control ? control : undefined,
                      pending,
                    ),
                  )}
              </section>
            );
          })}
        </div>
        <OverviewRail overview={overview} tools={tools} />
      </div>
    </>
  );
}

/* Invariant: What the item is doing right now, unless Paws only knows the state its group already names. */
function specificPhase(item: OverviewIssue): string | null {
  const phase = item.currentPhase;
  return !phase || phase.code === item.state || item.state === "merged" ? null : phase.text;
}

function overviewRow(
  id: string,
  item: OverviewIssue | undefined,
  need: NeedsYou | undefined,
  selected: boolean,
  now: string,
  focus: (id: string) => void,
  control: ((item: OverviewIssue) => Promise<void>) | undefined,
  pending: string,
) {
  const href = item ? routeHref({ view: "issues", id }) : need!.href;
  const title = item?.title ?? need!.title;
  const phase = item?.currentPhase;
  const phaseText = item && !need ? specificPhase(item) : null;
  const timing = phase && phaseTiming(phase, now);
  const quietFor = timing?.lastUpdate;
  const detail = [
    need && phase?.code !== "usage_pause" ? need.reason : (phaseText ?? statusDetail(item!)),
    ...(phaseText && quietFor ? [quietFor] : []),
  ].join(" · ");
  const since =
    item && !need && DONE_STATES.includes(item.state)
      ? finishedAt(item)
      : (phase?.since ?? item?.doing?.since ?? item?.stateTimes?.since);
  const active = !need && !phaseText && item?.state === "running" ? item.activeMs : undefined;
  const age = compactDuration(active ?? Date.parse(now) - Date.parse(since ?? ""));
  const ageDetail = [timing?.start, item && itemAgeLine(item)].filter(Boolean).join(" · ");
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
  const answer = need?.action === "Answer question";
  const action = answer
    ? "Answer"
    : need?.action === "Resume" || need?.action === "Retry"
      ? need.action
      : "Review";
  return (
    <GridRow key={id} selected={selected} className="overview-grid">
      <StatusGlyph state={item?.state ?? "awaiting_input"} glyphOnly />
      <a className="overview-id" data-overview-open={id} href={href} onFocus={() => focus(id)}>
        {id}
      </a>
      <a className="overview-title" href={href} tabIndex={-1} title={title}>
        <span>{title}</span>
        {context && <small>{context}</small>}
      </a>
      <span
        className={`overview-detail${need ? " overview-wait" : ""}`}
        title={phaseText && phase ? phaseLine(phase, now) : detail}
      >
        {need?.action === "Retry" ? detail.replace(/^Failed: /, "") : detail}
      </span>
      <span className="overview-action">
        {(need?.action === "Resume" || need?.action === "Retry") &&
        item?.workItemId &&
        item.version !== undefined &&
        control ? (
          <button
            type="button"
            className="overview-wait-link"
            disabled={!!pending}
            onClick={() => void control(item)}
            aria-label={`${need.action}: ${id}`}
          >
            {pending === id ? (need.action === "Resume" ? "Resuming…" : "Retrying…") : need.action}
          </button>
        ) : need ? (
          <a
            className="overview-wait-link"
            href={need.href}
            aria-label={`${need.action}: ${id}`}
            data-overview-answer={answer ? "" : undefined}
          >
            {action}
            {answer && need.href.endsWith("#issue-questions") && <ArrowRight size={14} />}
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

export const EMPTY_ISSUES = "No issues yet. Delegate an issue to Paws in Linear.";
