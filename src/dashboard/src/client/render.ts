import { SETTINGS_PAGES, renderSettingsPage, shownSettingsPage } from "./settings-pages";
import type {
  EvidenceListResponse,
  EvidenceMetadataResponse,
  MergeQueueResponse,
  OverviewIssue,
  OverviewResponse,
  IssueDetailResponse,
  ItemState,
  IssueListItem,
  IssueListResponse,
  StatusItem,
  StatusItemEvent,
  StatusLink,
  StatusQuestion,
  QuestionDetailResponse,
  QuestionListResponse,
  StatusRun,
  StatusRunSetup,
  StatusUsagePause,
  StatusVerdict,
} from "../contract";
import {
  ago,
  durationLabel,
  clock,
  clock24,
  esc,
  linkButtons,
  safeHref,
  linkList,
  queueLine,
  queueHeading,
  capLine,
  heldLine,
  waitReason,
  skillVersionLabel,
  statePill,
  utcClock,
} from "./format";
import { routeHref, routeResource, type Route } from "./route";
import { itemLabel, parseEngineUrl } from "./format";
import {
  attemptsOf,
  roundAttempt,
  emptyCloseoutView,
  renderCloseoutChecks,
  sectionOpen,
  type CloseoutView,
} from "./closeout";
import { renderRuleResults } from "./rules";
import { closeoutOverview } from "./closeout-section";
import { filedFromLine } from "./follow-ups";
import { issueQueueDetails, resultsSection } from "./results";
import { reviewFindingsSection } from "./review-findings";
import {
  evidenceSlot,
  renderEvidenceGallery,
  renderEvidencePage,
  type MediaInfo,
} from "./evidence";
import { PAGES } from "./navigation";
import { renderMergeQueue, type LaneFilter } from "./merge-queue";
import { renderIntake } from "./intake";
import { renderSetupChecklist } from "./setup-checklist";
import { renderPushOutages } from "./push-outage";
import { renderHealthAlerts, type HealthAlert } from "./health-alerts";
import { hoursLabel, itemAge, mergedTimesSection, stateTimeDetails } from "./state-times";
import { doingLabel, doingTimeLine, issueTimeLine, itemPill, itemTime } from "./doing";
import { journey, journeyStepper } from "./journey";
import { deadDeliveriesSection } from "./dead-deliveries";
import { visualReviewSection } from "./visual-review";
import { LINK_ASK_ACTIONS, LINK_ASK_ANCHORS, linkAskCard, riskCarryOverCard } from "./link-ask";
import { detailLine, detailToggle, detailGlyph, issueCi, timeInState } from "./issue-detail";
import { statusGlyph } from "./ui/design-row-markup";
import { riskCard } from "./risk";
import { renderQuestions } from "./questions";
import { dashboardPath } from "../../../dashboard-links";

export interface RenderModel {
  route: Route;
  phase: "loading" | "ready" | "error";
  overview?: OverviewResponse | null;
  alerts?: readonly HealthAlert[];
  mergeQueue?: MergeQueueResponse | null;
  mergeLanes?: { filter: LaneFilter; userId: string | null; query?: string };
  issues?: IssueListResponse | null;
  issue?: IssueDetailResponse | null;
  questions?: QuestionListResponse | null;
  question?: QuestionDetailResponse | null;
  missingQuestion?: string | null;
  evidenceList?: EvidenceListResponse | null;
  evidence?: EvidenceMetadataResponse | null;
  missingEvidence?: string | null;
  error: string | null;
  engineUrl: string | null;
  closeout?: CloseoutView;
  mediaInfo?: ReadonlyMap<string, MediaInfo>;
}

export interface Rendered {
  top: string;
  banner: string;
  content: string;
  title: string;
}

/** The Findings page loads its own data into this root. */
const FINDINGS_ROOT = `${pageHeading("findings")}<div id="findings-page"></div>`;
const PAGE_ROOTS: Partial<Record<Route["view"], string>> = {
  improvements: `${pageHeading("improvements")}<div id="improvements-page"></div>`,
  notebooks: `<h1>${PAGES.notebooks.title}</h1><div class="settings-body min-w-0 space-y-4"><p class="sub">${PAGES.notebooks.description}</p><div id="notebooks-page" class="agent-settings"></div></div>`,
};

export function render(model: RenderModel): Rendered {
  const route = model.route;
  const settingsPage = shownSettingsPage(route);
  const pageTitle = settingsPage
    ? SETTINGS_PAGES.find((page) => page.id === settingsPage)!.name
    : PAGES[model.route.view].title;
  const title = `Paws status · ${pageTitle}`;
  return {
    top: renderTop(model),
    banner: renderBanner(model),
    content:
      model.route.view === "alias"
        ? renderAlias(model)
        : model.route.view === "runners"
          ? '<div id="runner-settings"></div>'
          : model.route.view === "findings"
            ? FINDINGS_ROOT
            : PAGE_ROOTS[model.route.view]
              ? PAGE_ROOTS[model.route.view]!
              : settingsPage
                ? renderSettingsPage(settingsPage)
                : model.route.view === "questions"
                  ? renderQuestions({
                      selected: model.route.id,
                      list: model.questions ?? null,
                      detail:
                        model.question?.question.id === model.route.id ? model.question : null,
                      missing: model.route.id !== null && model.missingQuestion === model.route.id,
                      error: model.phase === "error" ? model.error : null,
                    })
                  : model.route.view === "evidence"
                    ? renderEvidence(model)
                    : model.route.view === "overview"
                      ? model.overview
                        ? viewOverview(model.overview, model.alerts)
                        : renderPending(model)
                      : model.route.view === "mergeQueue"
                        ? viewMergeQueue(model)
                        : model.phase !== "loading" && openDetail(model)
                          ? issuePage(
                              model.issue!,
                              model.closeout ?? emptyCloseoutView(),
                              model.engineUrl,
                            )
                          : model.phase !== "loading" && model.issues && route.view === "issues"
                            ? viewIssues(model.issues, route.id)
                            : renderPending(model),
    title,
  };
}

/** The issue page has its detail; the issue list is not read for it. */
export function openDetail(model: Pick<RenderModel, "route" | "issue">): boolean {
  return (
    model.route.view === "issues" &&
    model.route.id !== null &&
    model.issue?.issue.id === model.route.id
  );
}

function renderTop(_model: RenderModel): string {
  return "";
}

function renderBanner(model: RenderModel): string {
  const resource = routeResource(model.route);
  if (model.phase === "error" && resource !== null) {
    const kept =
      resource === "overview"
        ? model.overview
        : resource === "mergeQueue"
          ? model.mergeQueue
          : resource === "questions"
            ? model.questions
            : resource === "question"
              ? model.question
              : resource === "evidenceGallery"
                ? model.evidenceList
                : resource === "evidence"
                  ? model.evidence
                  : openDetail(model) || model.issues;
    return `<div class="err-bar" role="status"><span class="n">Offline</span><span>${esc(model.error ?? "Could not load status")}.${kept ? " Showing the last loaded page." : ""}</span></div>`;
  }
  return "";
}

function viewMergeQueue(model: RenderModel): string {
  const queue = model.mergeQueue;
  if (!queue || model.phase === "loading") return renderPending(model);
  return `${pageHeading("mergeQueue")}${renderPushOutages(queue)}${renderMergeQueue(queue, model.mergeLanes)}`;
}

function renderPending(model: RenderModel): string {
  if (model.phase === "error") {
    return `${pageHeading(model.route.view)}<div class="empty"><div>Status unavailable</div>${esc(model.error ?? "The engine did not return this page.")}<div><button class="btn primary" type="button" data-action="refresh">Retry</button></div></div>`;
  }
  return `${pageHeading(model.route.view)}<div class="empty" role="status">Loading status…</div>`;
}

function renderAlias(model: RenderModel): string {
  if (model.phase !== "ready") return renderPending(model);
  return `${pageHeading("alias")}<div class="empty">Link not found. It points to work that does not exist or that you cannot see.<div><a class="btn" href="${esc(routeHref({ view: "issues", id: null }))}">Open the issue list</a></div></div>`;
}

function renderEvidence(model: RenderModel): string {
  const route = model.route;
  if (route.view !== "evidence") return renderPending(model);
  const info = model.mediaInfo ?? new Map();
  if (route.id === null)
    return model.evidenceList
      ? renderEvidenceGallery(model.evidenceList, info, model.engineUrl)
      : renderPending(model);
  if (model.evidence?.evidence.id === route.id)
    return renderEvidencePage(model.evidence, info, model.engineUrl);
  if (model.missingEvidence === route.id) return renderEvidencePage(null, info, model.engineUrl);
  return renderPending(model);
}

/** One row of the overview's Needs you list. A primary button is a decision only a person makes. */
type NeedsYou = {
  itemId: string;
  title: string;
  reason: string;
  action: string;
  href: string;
  primary?: boolean;
};

function needsYou(overview: OverviewResponse): NeedsYou[] {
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
          primary: question.linkAsk.kind !== "question" && question.linkAsk.kind !== "rounds",
        },
      ];
    if (question)
      return [
        {
          itemId: item.id,
          title: item.title,
          reason: question.title,
          action: "Answer question",
          href: routeHref({ view: "questions", id: question.id }),
        },
      ];
    if (DONE_STATES.includes(item.state)) return [];
    const stopped = item.state === "awaiting_input" || item.state === "needs_human";
    const verdict = stopped ? item.verdict : null;
    const reason =
      verdict?.decision === "exhausted"
        ? "Automatic retries are used up."
        : item.state === "needs_human" || verdict?.decision === "blocked"
          ? "Work is blocked and needs a person."
          : item.state === "awaiting_input" || run?.state === "awaiting_input"
            ? "Waiting for your input."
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
            href: routeHref({ view: "issues", id: item.id }),
          },
        ]
      : [];
  });
  for (const question of overview.questions) {
    if (overview.issues.some((item) => item.id === question.itemId)) continue;
    attention.push({
      itemId: question.itemId,
      title: question.title,
      reason: "Waiting for your answer.",
      action: "Answer question",
      href: routeHref({ view: "questions", id: question.id }),
    });
  }
  return attention;
}

const DONE_STATES: readonly string[] = ["merged", "completed", "stopped"];
const CLOSED_STATES: readonly string[] = [...DONE_STATES, "cancelled"];
const RECENTLY_MERGED = 5;
const IN_FLIGHT = ["running", "verifying", "recovering"] as const;
/** Active states lead the items table in this order; any other open state follows them, then queued. */
const TABLE_ORDER = [...IN_FLIGHT, "awaiting_input", "paused", "merge_queue", "manual", "failed"];

function tableRank(state: string): number {
  if (state === "queued") return TABLE_ORDER.length + 1;
  const at = TABLE_ORDER.indexOf(state);
  return at === -1 ? TABLE_ORDER.length : at;
}

function statTile(label: string, value: number, detail: string, tone = ""): string {
  return `<div class="card stat-tile gap-1"><div class="text-xs text-muted-foreground">${esc(label)}</div><div class="font-mono text-2xl ${tone}" data-stat-value>${value}</div><div class="font-mono text-[11px] text-muted-foreground">${esc(detail)}</div></div>`;
}

function statTiles(overview: OverviewResponse, open: OverviewIssue[]): string {
  const inState = (state: string) => open.filter((item) => item.state === state);
  const flight = IN_FLIGHT.map((state) => [state, inState(state).length] as const);
  const awaiting = inState("awaiting_input");
  const oldest = Math.max(
    0,
    ...awaiting.map(
      (item) => item.stateTimes?.states.find((entry) => entry.state === "awaiting_input")?.ms ?? 0,
    ),
  );
  const queued = inState("queued");
  return `<div class="grid grid-cols-2 md:grid-cols-4 gap-3" role="group" aria-label="Work at a glance">${[
    statTile(
      "In flight",
      flight.reduce((sum, [, count]) => sum + count, 0),
      flight.map(([state, count]) => `${state} ${count}`).join(" · "),
    ),
    statTile(
      "Awaiting input",
      awaiting.length,
      oldest > 0 ? `oldest ${hoursLabel(oldest)}` : awaiting.length ? "waiting" : "nothing waiting",
      awaiting.length ? "text-state-awaiting" : "",
    ),
    statTile("Merge queue", overview.mergeQueueCount, "accepted, waiting to merge"),
    statTile("Queued", queued.length, `${queued.filter((item) => item.held).length} held`),
  ].join("")}</div>`;
}

function itemsTable(open: OverviewIssue[], now: number): string {
  const rows = [...open]
    .sort((left, right) => tableRank(left.state) - tableRank(right.state))
    .map(
      (item) =>
        `<tr data-issue-id="${esc(item.id)}"><td><a href="${routeHref({ view: "issues", id: item.id })}"><span class="lin-id">${esc(item.id)}</span></a></td><td>${esc(item.title)}</td><td>${statePill(item.state, item.state)}</td><td>${waitingCell(item, now)}</td><td>${itemAge(item) || "—"}</td></tr>`,
    )
    .join("");
  return `<section class="flex min-w-0 flex-col gap-3" aria-labelledby="work-heading"><div class="between"><h2 id="work-heading">Items <span class="cnt">${open.length}</span></h2><a href="${routeHref({ view: "issues", id: null })}">All issues</a></div>
    ${
      open.length
        ? `<div class="overflow-x-auto [&_table]:min-w-[40rem] [&_td]:[overflow-wrap:normal] [&_th]:whitespace-nowrap [&_.lin-id]:whitespace-nowrap [&_.st]:whitespace-nowrap"><table class="run-table"><thead><tr><th>Item</th><th>Title</th><th>State</th><th>Waiting</th><th>Age</th></tr></thead><tbody>${rows}</tbody></table></div>`
        : '<p class="muted">No open work right now.</p>'
    }</section>`;
}

/** What the item waits on: its queue line or hold, else what its runner is doing. */
function waitingCell(item: OverviewIssue, now: number): string {
  const wait = waitingFor(item);
  if (wait) return esc(wait);
  const label = item.doing?.stalled
    ? `Stalled: ${doingLabel(item) ?? "no live work and no change for 30 min"}`
    : doingLabel(item);
  const line = [label, doingTimeLine(item, now)].filter(Boolean).join(" · ");
  return line ? `<span data-item-time>${esc(line)}</span>` : "—";
}

function viewOverview(overview: OverviewResponse, alerts?: readonly HealthAlert[]): string {
  const warnings = `${renderHealthAlerts(alerts, overview.generatedAt)}${renderSetupChecklist(overview.setup)}${renderPushOutages(overview)}`;
  const intake = renderIntake(overview);
  if (!overview.issues.length && !overview.questions.length)
    return `${pageHeading("overview")}${warnings}${intake}<div class="empty">${esc(EMPTY_ISSUES)}<p class="muted">${esc(EMPTY_PAGES)}</p></div>`;
  const attention = needsYou(overview);
  const now = Date.parse(overview.generatedAt);
  const open = overview.issues.filter((item) => !CLOSED_STATES.includes(item.state));
  const merged = overview.issues
    .filter((item) => item.state === "merged")
    .map((item) => ({ item, at: mergedAt(item) }))
    .sort((left, right) => right.at.localeCompare(left.at))
    .slice(0, RECENTLY_MERGED);
  const count = (value: number) => ` <span class="cnt">${value}</span>`;
  return `${pageHeading("overview")}${warnings}
    <div class="flex min-w-0 flex-col gap-5">${statTiles(overview, open)}
    <div class="flex flex-wrap items-start gap-5"><div class="min-w-0 flex-[2_1_36rem]">${itemsTable(open, now)}</div>
    <div class="flex min-w-0 flex-1 basis-80 max-w-sm flex-col gap-5 max-md:max-w-none">
    <section class="overview-section" aria-labelledby="attention-heading"><h2 id="attention-heading">Needs you${count(attention.length)}</h2>
      ${attention.length ? `<ul class="overview-work" role="list">${attention.map((entry) => `<li class="overview-row" data-item="${esc(entry.itemId)}"><div class="overview-copy"><div><span class="lin-id">${esc(entry.itemId)}</span> <b>${esc(entry.title)}</b></div><p class="muted">${esc(entry.reason)}</p>${ageOf(overview, entry.itemId)}</div><a class="btn${entry.primary ? " primary" : ""}" href="${entry.href}" aria-label="${esc(`${entry.action}: ${entry.itemId}`)}">${esc(entry.action)}</a></li>`).join("")}</ul>` : '<p class="muted">Nothing needs your attention.</p>'}
    </section>
    ${intake}
    ${
      merged.length
        ? `<section class="overview-section" aria-labelledby="merged-heading"><h2 id="merged-heading">Recently merged</h2><ul class="overview-work" role="list">${merged
            .map(
              ({ item, at }) =>
                `<li class="work-row" data-item="${esc(item.id)}"><a class="work-title" href="${routeHref({ view: "issues", id: item.id })}"><span class="lin-id">${esc(item.id)}</span> <b>${esc(item.title)}</b></a><p class="work-facts"><span class="muted">${esc([item.pr ? `PR #${item.pr.number}` : "", at ? `merged ${ago(at, overview.generatedAt)}` : ""].filter(Boolean).join(" · "))}</span></p></li>`,
            )
            .join("")}</ul></section>`
        : ""
    }
    ${mergedTimesSection(overview.mergedTimes ?? undefined)}
    </div></div></div>`;
}

function waitingFor(item: OverviewIssue): string | null {
  if (item.queue && !item.held && !item.blockers.length) return queueLine(item.queue);
  return waitReason(item);
}

function mergedAt(item: OverviewIssue): string {
  const merge = [...(item.timeline ?? [])].reverse().find((event) => event.to === "merged");
  return merge?.at ?? item.stateTimes?.until ?? "";
}

function ageOf(overview: OverviewResponse, itemId: string): string {
  const item = overview.issues.find((entry) => entry.id === itemId);
  return item ? itemAge(item) : "";
}

const EMPTY_ISSUES = "No issues yet. Delegate an issue to Paws in Linear.";
const EMPTY_PAGES = "Questions, the merge queue and findings fill as work moves through Paws.";

function viewIssues(list: IssueListResponse, id: string | null): string {
  const selected = id ? list.issues.find((item) => item.id === id) : undefined;
  if (id && !selected)
    return `${pageHeading("issues")}<div class="empty">Issue not found. Choose an issue from the list.</div>${entityPicker(
      "Issue",
      list.issues.map((item) => ({
        value: routeHref({ view: "issues", id: item.id }),
        label: `${item.id} · ${item.title}`,
      })),
      "",
    )}`;
  // The issue page renders from its own detail; the list does not carry its Closeout attempts.
  if (selected) return issuePending();
  if (!list.issues.length)
    return `${pageHeading("issues")}<div class="empty">${esc(EMPTY_ISSUES)}</div>`;
  return `${pageHeading("issues")}
    <div class="issue-filters" role="group" aria-label="Filter issues">
      <button type="button" class="btn on" data-action="issue-filter" data-issue-filter="all" aria-pressed="true">All</button>
      <button type="button" class="btn" data-action="issue-filter" data-issue-filter="active" aria-pressed="false">Active</button>
      <button type="button" class="btn" data-action="issue-filter" data-issue-filter="needs" aria-pressed="false">Needs attention</button>
      <button type="button" class="btn" data-action="issue-filter" data-issue-filter="done" aria-pressed="false">Done</button>
    </div>
    ${projectFilter(list.issues)}
    <label class="field issue-search"><span>Search</span><input type="search" id="issue-search" name="issue-search" data-issue-search-field placeholder="Issue id, title, state or project" aria-label="Search issues" autocomplete="off" aria-keyshortcuts="/"></label>
    <div class="overflow-x-auto [&_td]:[overflow-wrap:normal] [&_th]:whitespace-nowrap [&_.lin-id]:whitespace-nowrap [&_.st]:whitespace-nowrap"><table class="run-table issues-table"><thead><tr><th>Item</th><th>Title</th><th>State</th><th class="hide-phone">Project</th><th class="hide-phone">Waiting</th><th>Age</th></tr></thead><tbody>${list.issues.map((item) => issueRow(list.generatedAt, item)).join("")}</tbody></table></div>
    <p class="empty issue-filter-empty" hidden>No issues match this filter.</p>`;
}

function issuePending(): string {
  return `${pageHeading("issues")}<div class="empty" role="status">Loading issue…</div>`;
}

/** The value the project filter uses for issues without a Linear project. */
export const NO_PROJECT_FILTER = "none";

export type IssueStateFilter = "all" | "active" | "needs" | "done";

export type IssueListFilter = { state: IssueStateFilter; project: string; query?: string };

const ISSUE_BUCKET_LABELS: Record<Exclude<IssueStateFilter, "all">, string> = {
  active: "Active",
  needs: "Needs attention",
  done: "Done",
};

/** Whether an Issues row shows under a state filter, a project filter (empty for any) and a text query. */
export function issueRowMatches(
  row: { state: string | undefined; project: string | undefined; text?: string | undefined },
  filter: IssueListFilter,
): boolean {
  const query = (filter.query ?? "").trim().toLowerCase();
  return (
    (filter.state === "all" || row.state === filter.state) &&
    (!filter.project || row.project === filter.project) &&
    (!query || (row.text ?? "").toLowerCase().includes(query))
  );
}

/** The Issues list filter a URL query string asks for (`state`, `project`, `q`). */
export function issueFilterFromSearch(search: string): Required<IssueListFilter> {
  const params = new URLSearchParams(search);
  const state = params.get("state");
  return {
    state: state === "active" || state === "needs" || state === "done" ? state : "all",
    project: params.get("project") ?? "",
    query: params.get("q") ?? "",
  };
}

/** A URL query string carrying an Issues list filter, leaving out defaults and keeping other params. */
export function issueFilterSearch(search: string, filter: Required<IssueListFilter>): string {
  const params = new URLSearchParams(search);
  const set = (key: string, value: string) => (value ? params.set(key, value) : params.delete(key));
  set("state", filter.state === "all" ? "" : filter.state);
  set("project", filter.project);
  set("q", filter.query);
  const text = params.toString();
  return text ? `?${text}` : "";
}

export function issueSearchText(item: IssueListItem): string {
  return [
    item.id,
    item.title,
    item.state,
    itemLabel(item.state),
    ISSUE_BUCKET_LABELS[issueBucket(item)],
    item.project?.name ?? "",
  ]
    .join(" ")
    .toLowerCase();
}

/** A project picker built from the Linear projects of the listed issues. */
function projectFilter(items: readonly IssueListItem[]): string {
  const projects = new Map<string, string>();
  for (const item of items) if (item.project) projects.set(item.project.id, item.project.name);
  if (!projects.size) return "";
  const options = [...projects]
    .sort(
      ([leftId, left], [rightId, right]) =>
        left.localeCompare(right) || leftId.localeCompare(rightId),
    )
    .map(([id, name]) => `<option value="${esc(id)}">${esc(name)}</option>`)
    .join("");
  const none = items.some((item) => !item.project)
    ? `<option value="${NO_PROJECT_FILTER}">No project</option>`
    : "";
  return `<label class="field issue-project-filter"><span>Project</span><select name="issue-project" data-issue-project-filter aria-label="Filter by project"><option value="">Any project</option>${options}${none}</select></label>`;
}

function issueRow(generatedAt: string, item: IssueListItem): string {
  const blockers = item.blockers;
  const reason = waitReason(item) ?? (blockers.length ? `Blocked by ${blockers.join(", ")}` : null);
  const blocked = blockers.length
    ? `<div class="text-xs text-muted-foreground" data-blockers>${relatedIssues(blockers)}</div>`
    : "";
  return `<tr class="issue-row" data-issue-state="${issueBucket(item)}" data-issue-id="${esc(item.id)}" data-issue-project="${esc(item.project?.id ?? NO_PROJECT_FILTER)}" data-issue-search="${esc(issueSearchText(item))}"><td><a href="${routeHref({ view: "issues", id: item.id })}"><span class="lin-id">${esc(item.id)}</span></a></td><td>${esc(item.title)}${blocked}</td><td>${itemPill(item)}</td><td class="hide-phone">${esc(item.project?.name ?? "—")}</td><td class="hide-phone">${reason ? `<span class="muted" data-wait-reason>${esc(reason)}</span>` : "—"}</td><td>${itemTime(item, Date.parse(generatedAt)) || "—"}</td></tr>`;
}

function issueBucket(item: IssueListItem): "needs" | "done" | "active" {
  if (["needs_human", "awaiting_input"].includes(item.state)) return "needs";
  if (item.state === "merged" || item.state === "completed") return "done";
  return "active";
}

function relatedIssues(ids: readonly string[]): string {
  return `<div class="row wrap">${issueLinks(ids)}</div>`;
}

function issueLinks(ids: readonly string[], separator = ""): string {
  return ids
    .map((id) => `<a href="${routeHref({ view: "issues", id })}">${esc(id)}</a>`)
    .join(separator);
}

/**
 * Everything about one issue: its state, the timeline of every engine run, Closeout, reviews,
 * questions, fix rounds, and the pull request and merge.
 */
function issuePage(
  snapshot: IssueDetailResponse,
  closeout: CloseoutView,
  engineUrl: string | null,
): string {
  const item = snapshot.issue;
  const earlier = snapshot.earlierSessions;
  const run = itemRun(snapshot, item, earlier);
  const verdict = attemptVerdict(snapshot, item, run);
  const engine = engineUrl === null ? null : parseEngineUrl(engineUrl);
  const transcriptPath =
    run === undefined ? null : dashboardPath(`/runs/${encodeURIComponent(run.id)}/transcript`);
  const transcriptHref =
    transcriptPath === null || snapshot.source !== "live"
      ? null
      : engine === null
        ? transcriptPath
        : new URL(transcriptPath, engine).href;
  const now = journey(item, run, verdict);
  const time = issueTimeLine(item, Date.parse(snapshot.generatedAt));
  const asked = snapshot.questions.filter(
    (question) =>
      question.itemId === item.id &&
      (run === undefined || question.runId === null || inRun(run, question.runId)) &&
      !item.visualReviews?.some((review) => review.questionId === question.id),
  );
  const linear = issueLinearUrl(item);
  const delegated = item.stateTimes?.since;
  const openQuestion = asked[0];
  const exhausted =
    verdict?.decision === "exhausted" && item.state !== "merged" && item.state !== "completed";
  const waitingReview =
    item.state === "awaiting_input" && item.visualReviews?.at(-1)?.state === "waiting";
  const action = openQuestion?.linkAsk
    ? `#${LINK_ASK_ANCHORS[openQuestion.linkAsk.kind]}`
    : openQuestion
      ? "#issue-questions"
      : waitingReview
        ? "#issue-visual-review"
        : "#issue-closeout";
  const blocking =
    exhausted || openQuestion || waitingReview
      ? `<aside class="issue-blocking">${detailGlyph("needs_human")}<div><strong>${exhausted ? "Closeout exhausted" : "Waiting for your input"}</strong><p>${esc(plainTask(openQuestion?.title ?? (exhausted ? verdict.summary : now.reason)))}</p><a href="${action}">${openQuestion || waitingReview ? "Review request" : "Review Closeout"}</a></div></aside>`
      : "";
  return `<article class="issue-page">
    <div class="issue-document">
    <header class="issue-heading">
      <div class="issue-id-row"><span class="lin-id">${esc(item.id)}</span>${statusGlyph({ state: item.state })}${delegated ? `<span>${esc(ago(delegated, snapshot.generatedAt).replace(/ ago$/, ""))} since delegated</span>` : ""}${issueActions(item, linear)}</div>
      <h1 class="issue-title">${esc(item.title)}</h1>
    </header>
    ${journeyStepper(now, {
      queue: item.mergeQueue?.position,
      timeline: item.timeline,
      delegated: delegated ? ago(delegated, snapshot.generatedAt) : undefined,
      closeout: verdict?.decision,
      ci: issueCi(snapshot, item),
      merged: item.state !== "completed",
    })}
    ${blocking}
    ${hostDiskFullNotice(item)}
    ${usageWaitLine(item)}
    ${queueNotice(item, snapshot.generatedAt)}
    ${deadDeliveriesSection(snapshot, item.id)}
    ${
      asked.length
        ? `<div id="issue-questions">${asked
            .map((question) =>
              question.linkAsk
                ? linkAskCard(question)
                : `<section class="issue-line-section"><h2>${esc(question.title)}</h2>${detailLine(`<span></span><span>${esc(plainTask(question.body))}</span>`)}<div class="row wrap">${linkList(question.links)}</div></section>`,
            )
            .join("")}</div>`
        : ""
    }
    <div id="issue-visual-review">${visualReviewSection(snapshot, item, engineUrl, run?.itemId)}</div>
    ${resultsSection(snapshot, item)}
    ${closeoutSection(snapshot, item, verdict, run, closeout, engineUrl, asked)}
    ${verdict || !run ? "" : evidenceSlot(snapshot, run.id)}
    ${historySection(snapshot, item, run, closeout, transcriptHref)}
    ${issueQueueDetails(item)}
    ${filedFromLine(snapshot)}
    ${run?.usagePause ? usagePauseSection(item, run, run.usagePause) : run ? executionControls(item, run) : ""}
    </div>
    ${issueProperties(snapshot, item, run, verdict, linear, time)}
  </article>`;
}

function closeoutSection(
  snapshot: IssueDetailResponse,
  item: StatusItem,
  verdict: StatusVerdict | undefined,
  run: StatusRun | undefined,
  view: CloseoutView,
  engineUrl: string | null,
  asked: readonly StatusQuestion[],
): string {
  const key = `closeout:${item.id}`;
  const details = [
    verdict
      ? `<section class="closeout-section" aria-label="Closeout">${renderCloseoutChecks(verdict, view, engineUrl, item.pr, item.state, { heading: "Checks" })}</section>${run ? evidenceSlot(snapshot, run.id) : ""}${reviewFindingsSection(verdict, view)}${renderRuleResults(verdict, view, engineUrl)}`
      : "",
    riskCarryOverSection(snapshot, item),
    riskCard(snapshot.risk),
  ].join("");
  const open = sectionOpen(
    view,
    key,
    snapshot.questions.some(
      (question) =>
        question.itemId === item.id &&
        (question.linkAsk?.kind === "rule" || question.linkAsk?.kind === "risk"),
    ),
  );
  const attempts = verdict ? attemptsOf(verdict) : [];
  const latest = attempts.at(-1);
  const disclosure = details ? detailToggle(key, open, "Verification details") : "";
  const summary =
    verdict && latest
      ? `${esc(latest.decision[0]!.toUpperCase() + latest.decision.slice(1))}${latest.headSha ? ` at <code>${esc(latest.headSha.slice(0, 7))}</code>` : ""} · round ${roundAttempt(attempts, latest)} of ${verdict.maxAttempts}`
      : "Closeout hasn't run yet.";
  const checks = latest?.checks.filter((check) => check.kind !== "rule") ?? [];
  const rules = latest?.checks.filter((check) => check.kind === "rule") ?? [];
  const rows = checks.map((check) => {
    const passed =
      check.state === "passed" ||
      check.approval?.state === "approved" ||
      check.approval?.state === "bypassed";
    const state = passed
      ? "merged"
      : check.state === "running"
        ? "running"
        : check.state === "skipped" || check.state === "pending"
          ? "queued"
          : "needs_human";
    return detailLine(
      `<span aria-hidden="true">${detailGlyph(state)}</span><span>${esc(check.id)} <span class="issue-meta">${esc(check.kind === "review" ? [check.command, check.detail].filter(Boolean).join(" · ") || "Independent review" : check.command)}</span></span><span class="issue-line-end">${check.elapsedMs == null ? esc(check.state) : esc(durationLabel(check.elapsedMs))}</span>`,
    );
  });
  for (const review of verdict?.reviews ?? []) {
    if (checks.some((check) => check.id === review.id)) continue;
    const findings = review.rounds.at(-1)?.findings.filter((finding) => !finding.preExisting) ?? [];
    rows.push(
      detailLine(
        `${detailGlyph(findings.some((finding) => finding.blocking) ? "needs_human" : "merged")}<span>${esc(review.id)}</span><span class="issue-line-end">${findings.length} open findings</span>`,
      ),
    );
  }
  return `<section id="issue-closeout" class="issue-line-section closeout-overview" aria-label="Closeout">
    <div class="issue-section-heading"><h2>Closeout</h2><span class="issue-meta" data-closeout-summary>${summary}</span>${disclosure}</div>
    <div class="issue-lines">${rows.join("")}${detailLine(`<span></span><span class="issue-meta">Rules: ${rules.length ? `${rules.length} ran` : "none ran"} · Risk: ${esc(snapshot.risk?.tier ?? "not classified")}</span>`)}</div>
    ${open && details ? `<div class="issue-fold-body">${closeoutOverview(verdict, snapshot.risk, asked)}${details}</div>` : ""}
    </section>`;
}

/** The kept approval, unless a risk ask on the item is open again. */
function riskCarryOverSection(snapshot: IssueDetailResponse, item: StatusItem): string {
  if (!item.riskCarryOver) return "";
  const asking = snapshot.questions.some(
    (question) => question.itemId === item.id && question.linkAsk?.kind === "risk",
  );
  return asking ? "" : riskCarryOverCard(item.riskCarryOver);
}

function issueProperties(
  snapshot: IssueDetailResponse,
  item: StatusItem,
  run: StatusRun | undefined,
  verdict: StatusVerdict | undefined,
  linear: string | null,
  time: string | null,
): string {
  const repository = snapshot.project.repo;
  const properties: [string, string][] = [
    [
      "Status",
      statusGlyph({ state: item.state }) +
        (item.mergeQueue ? ` · #${item.mergeQueue.position}` : ""),
    ],
    ["Project", esc(item.project?.name ?? "No project")],
    ["Repository", `<code>${esc(repository)}</code>`],
    [
      "Branch",
      item.branch ? `<code title="${esc(item.branch)}">${esc(item.branch)}</code>` : "Unassigned",
    ],
    ["Delegated by", esc(item.owner ?? "Unknown")],
    [
      "Agent",
      esc(run?.agent ?? item.agent) +
        (run?.reviewer ? ` <span class="issue-meta">· reviewer ${esc(run.reviewer)}</span>` : ""),
    ],
    ["Runner", esc(run?.runner ?? "Not placed yet")],
  ];
  const reviews = verdict?.reviews?.map((review) => review.id) ?? [];
  if (reviews.length) properties.push(["Reviews", esc(reviews.join(", "))]);
  if (run && run.startedAt !== item.stateTimes?.since)
    properties.push(["Started", esc(ago(run.startedAt, snapshot.generatedAt))]);
  if (time)
    properties.push(["Time budget", `<span class="muted" data-item-now>${esc(time)}</span>`]);
  const relations: [string, string][] = [];
  if (snapshot.blocks.length) relations.push(["Blocks", issueLinks(snapshot.blocks, ", ")]);
  if (item.blockers.length) relations.push(["Blocked by", issueLinks(item.blockers, ", ")]);
  const external = (url: string, label: string) =>
    `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>`;
  const links: [string, string][] = [];
  if (linear) links.push(["Linear", external(linear, item.id)]);
  const github = item.pr && safeHref(item.pr.url);
  if (github && item.pr) links.push(["GitHub", external(github, `PR #${item.pr.number}`)]);
  const session = item.session && safeHref(item.session.url);
  if (session && item.session) {
    links.push([
      "Session",
      external(session, "Linear session") +
        (item.session.shared.length ? ` shared with ${issueLinks(item.session.shared, ", ")}` : ""),
    ]);
  }
  const rest = item.links.filter((link) => link.href !== linear && link.href !== item.pr?.url);
  return `<aside class="issue-rail" aria-label="Issue properties">
    <h2>Properties</h2>${factList(properties)}
    ${relations.length ? `<h2>Relations</h2>${factList(relations)}` : ""}
    ${timeInState(item.stateTimes)}
    ${links.length || rest.length ? `<h2>Links</h2>${factList(links)}${linkButtons(rest)}` : ""}
    </aside>`;
}

const EXTERNAL_LINK =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"></path><path d="M10 14 21 3"></path><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h3"></path></svg>';

function isLinear(href: string): boolean {
  try {
    return new URL(href).hostname === "linear.app";
  } catch {
    return false;
  }
}

function issueLinearUrl(item: StatusItem): string | null {
  const link = item.links.find((candidate) => isLinear(candidate.href) && safeHref(candidate.href));
  return link ? safeHref(link.href) : null;
}

function issueActions(item: StatusItem, linear: string | null): string {
  const github = item.pr ? safeHref(item.pr.url) : null;
  const open = (href: string, label: string, key: string) =>
    `<a class="btn" data-issue-key="${key}" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(label)} ${EXTERNAL_LINK}</a>`;
  return `<div class="issue-actions">${linear ? open(linear, "Open in Linear", "o") : ""}${github && item.pr ? open(github, `Open PR #${item.pr.number}`, "p") : ""}</div>`;
}

function factList(facts: ReadonlyArray<[string, string]>): string {
  return `<dl class="issue-facts-grid">${facts.map(([term, value]) => `<div><dt>${term}</dt><dd>${value}</dd></div>`).join("")}</dl>`;
}

function runDetails(item: StatusItem, run: StatusRun | undefined): string {
  const parts = [
    item.linearRequests === undefined
      ? ""
      : factList([["Linear requests", String(item.linearRequests)]]),
    itemTimeline(item),
    run?.setup ? runSetupSection(run.setup) : "",
  ].filter(Boolean);
  return parts.length ? `<div class="run-details">${parts.join("")}</div>` : "";
}

const RESTART_REASON_LABELS: Record<string, string> = {
  findings: "Closeout findings",
  ci: "failing CI",
  review: "review feedback",
  conflict: "a merge conflict",
  follow_up: "a follow-up in Linear",
  answer: "an answer",
};

/** Every committed state change of the item and its agent's CI re-runs, oldest first. */
function itemTimeline(item: StatusItem): string {
  if (!item.timeline?.length) return "";
  return `<section class="item-timeline" aria-labelledby="item-timeline-heading"><h3 id="item-timeline-heading">State changes</h3>
    <ol class="timeline-list" role="list">${timelineGroups(item.timeline)
      .map((group) => (group.length === 1 ? itemTimelineEntry(group[0]!) : timelineLoop(group)))
      .join("")}</ol></section>`;
}

export function timelineGroups(entries: readonly StatusItemEvent[]): StatusItemEvent[][] {
  const same = (left: StatusItemEvent | undefined, right: StatusItemEvent | undefined) =>
    left !== undefined &&
    right !== undefined &&
    left.kind !== "ci_rerun" &&
    left.kind === right.kind &&
    left.from === right.from &&
    left.to === right.to &&
    left.event === right.event;
  const groups: StatusItemEvent[][] = [];
  let at = 0;
  while (at < entries.length) {
    let end = at;
    while (same(entries[end], entries[end + 2]) && same(entries[end + 1], entries[end + 3]))
      end += 2;
    if (end > at && entries[at]!.to !== entries[at + 1]!.to) {
      groups.push(entries.slice(at, end + 2));
      at = end + 2;
    } else {
      groups.push([entries[at]!]);
      at += 1;
    }
  }
  return groups;
}

const plainWords = (value: string) => esc(value.replaceAll("_", " "));

/** `event → state` in mono: what happened and the state it led to. */
function timelineMove(event: string, to: string, extra = ""): string {
  return `<p class="timeline-move font-mono text-xs">${plainWords(event)} <span class="text-muted-foreground"><span aria-hidden="true">→</span><span class="sr-only">to</span> ${esc(timelineStateLabel(to))}</span>${extra}</p>`;
}

function timelineTime(at: string): string {
  return `<time datetime="${esc(at)}" title="${esc(at)}">${esc(clock24(at))}</time>`;
}

/** The dot takes its `to` state's color in the theme, as the state badge does. */
function timelineDot(to: string): string {
  return `<span class="timeline-dot" data-state="${esc(to)}" aria-hidden="true"></span>`;
}

function timelineEntry(kind: string, to: string, move: string, meta: string[]): string {
  return `<li data-kind="${esc(kind)}">${timelineDot(to)}<div class="timeline-body">${move}<p class="timeline-meta mono muted text-muted-foreground">${meta.filter(Boolean).join(" · ")}</p></div></li>`;
}

function timelineLoop(group: readonly StatusItemEvent[]): string {
  const [first, second] = group as [StatusItemEvent, StatusItemEvent];
  const last = group.at(-1)!;
  return timelineEntry(
    "loop",
    first.to,
    timelineMove(
      first.event,
      first.to,
      ` · ${plainWords(second.event)} <span class="text-muted-foreground"><span aria-hidden="true">→</span><span class="sr-only">to</span> ${esc(timelineStateLabel(second.to))}</span> <span class="tag">${group.length / 2} times</span>`,
    ),
    [`${timelineTime(first.at)}–${timelineTime(last.at)}`],
  );
}

function ciRerunEntry(entry: StatusItemEvent): string {
  const runs = entry.runIds?.length
    ? `workflow run ${entry.runIds.map((id) => esc(String(id))).join(", ")}`
    : "";
  return timelineEntry("ci_rerun", entry.to, timelineMove("ci_rerun", entry.to), [
    timelineTime(entry.at),
    `CI re-run requested by the agent: ${esc(entry.reason ?? "")}`,
    runs,
  ]);
}

function itemTimelineEntry(entry: StatusItemEvent): string {
  if (entry.kind === "ci_rerun") return ciRerunEntry(entry);
  const why =
    entry.kind === "restart"
      ? `Back to the agent for ${esc(RESTART_REASON_LABELS[entry.reason ?? ""] ?? (entry.reason ?? "a restart").replaceAll("_", " "))}.`
      : entry.kind === "ask"
        ? `Asked a person: ${plainWords(entry.reason ?? "a question")}.`
        : entry.reason
          ? plainWords(entry.reason)
          : "";
  return timelineEntry(entry.kind, entry.to, timelineMove(entry.event, entry.to), [
    timelineTime(entry.at),
    why,
    entry.actor ? `by ${esc(entry.actor)}` : "",
  ]);
}

function timelineStateLabel(state: string): string {
  return ["recovering", "paused", "cancelled", "manual", "failed"].includes(state)
    ? state[0]!.toUpperCase() + state.slice(1)
    : itemLabel(timelineState(state));
}

function timelineState(state: string): ItemState {
  switch (state) {
    case "queued":
    case "planning":
    case "running":
    case "awaiting_input":
    case "verifying":
    case "merge_queue":
    case "merged":
    case "completed":
      return state;
    case "manual":
    case "failed":
      return "needs_human";
    case "paused":
    case "cancelled":
      return "stopped";
    default:
      return "running";
  }
}

const HISTORY_ENDS: Record<string, string> = {
  merged: "Merged",
  completed: "Completed",
  failed: "Stopped",
  cancelled: "Cancelled",
  manual: "Taken over",
};

function historyEvents(
  item: StatusItem,
  run: StatusRun | undefined,
): [string, ItemState, string, string][] {
  const timeline = (item.timeline ?? []).filter((entry) => entry.kind !== "ci_rerun");
  const events: [string, ItemState, string, string][] = [];
  const start = timeline.find((entry) => entry.event === "dispatched")?.at ?? run?.startedAt;
  if (start) events.push([start, "running", "Started", run?.runner ?? ""]);
  let round = 0;
  let opened = false;
  timeline.forEach((entry, at) => {
    const state = timelineState(entry.to);
    const reason =
      RESTART_REASON_LABELS[entry.reason ?? ""] ?? (entry.reason ?? "").replaceAll("_", " ");
    if (
      entry.event === "closeout_accepted" ||
      (entry.from === "verifying" && (entry.event === "restart" || entry.kind === "ask"))
    ) {
      round += 1;
      const outcome =
        entry.event === "closeout_accepted"
          ? "accepted"
          : entry.event === "restart"
            ? `sent back for ${reason || "a restart"}`
            : "asked a person";
      events.push([entry.at, state, `Closeout round ${round}: ${outcome}`, ""]);
    } else if (entry.event === "restart" && entry.from !== "awaiting_input") {
      events.push([entry.at, state, `Sent back to the agent for ${reason || "a restart"}`, ""]);
    }
    if (entry.event === "turn_ended" && entry.to === "verifying")
      events.push([entry.at, state, "Turn ended, Closeout started", `round ${round + 1}`]);
    if (entry.kind === "ask") {
      const answer = timeline
        .slice(at + 1)
        .find((next) => next.from === "awaiting_input" && next.kind !== "ask");
      events.push([
        entry.at,
        state,
        `Asked: ${(entry.reason ?? "a question").replaceAll("_", " ")} · ${answer ? `answered ${clock24(answer.at)}` : "waiting"}`,
        "",
      ]);
    }
    if (entry.event === "closeout_accepted" && item.pr && !opened) {
      opened = true;
      events.push([
        run?.activity.find((line) => line.text.includes(item.pr!.url))?.at ?? entry.at,
        state,
        `Opened pull request #${item.pr.number}`,
        "",
      ]);
    }
    if (HISTORY_ENDS[entry.to]) events.push([entry.at, state, HISTORY_ENDS[entry.to]!, ""]);
  });
  return events.toSorted((left, right) => right[0].localeCompare(left[0]));
}

function historySection(
  snapshot: IssueDetailResponse,
  item: StatusItem,
  run: StatusRun | undefined,
  view: CloseoutView,
  transcriptHref: string | null,
): string {
  const rounds = fixRounds(snapshot, item, run);
  const extra = runDetails(item, run);
  if (!run && !rounds && !extra) return "";
  const events = historyEvents(item, run);
  const key = `history:${item.id}`;
  const open = sectionOpen(view, key, false);
  const transcript =
    transcriptHref === null
      ? ""
      : `<a class="history-transcript text-sm" href="${esc(transcriptHref)}" target="_blank" rel="noopener" aria-label="Open full agent transcript">Transcript</a>`;
  const list = events.length
    ? `<div class="issue-lines history-list" role="list">${events
        .map(([at, state, label, detail]) =>
          detailLine(
            `${timelineTime(at)}${detailGlyph(state)}<span>${esc(label)} <span class="issue-meta">${esc(detail)}</span></span><span class="issue-line-end">${esc(ago(at, snapshot.generatedAt))}</span>`,
            { role: "listitem", className: "issue-history-line" },
          ),
        )
        .join("")}</div>`
    : "";
  const details = `${
    run
      ? `${stateTimeDetails(item.stateTimes)}${activityActions(
          null,
          run.links.filter((link) => !item.links.some((shown) => shown.href === link.href)),
        )}${activityLog(`activity-${run.id}`, run)}`
      : ""
  }${rounds}${extra}`;
  return `<section class="issue-line-section history-section" aria-label="History"><div class="issue-section-heading"><h2 id="activity-heading">History</h2>${transcript}</div>${list}${detailToggle(key, open, `Every event (${run?.activity.length ?? 0})`)}${open ? `<div class="issue-fold-body">${details}</div>` : ""}</section>`;
}

/** CI reads that failed on the pull request, and what Paws did next. */
function fixRounds(
  snapshot: IssueDetailResponse,
  item: StatusItem,
  run: StatusRun | undefined,
): string {
  const rounds = snapshot.ciRounds.filter(
    (round) =>
      round.itemId === item.id &&
      (round.runId === null || run === undefined || inRun(run, round.runId)),
  );
  if (!rounds.length) return "";
  const next = (round: (typeof rounds)[number]) =>
    round.next === "agent"
      ? `fix ${round.fix ?? "?"} of ${round.fixLimit} sent to the agent`
      : round.next === "asked"
        ? "asked in Linear"
        : "stopped";
  return `<section class="fix-rounds" aria-labelledby="fix-rounds-heading"><h2 id="fix-rounds-heading">Fix rounds</h2><ol class="issue-items" role="list">${rounds
    .map((round) => {
      const failed = round.checks.filter((check) => check.state === "failed");
      return `<li><div><b>CI round ${round.round}</b> on <span class="mono">${esc(round.head.slice(0, 7))}</span> · ${esc(next(round))} · <span class="muted">${esc(clock24(round.recordedAt))}</span></div>${failed.length ? `<div class="row wrap">${failed.map((check) => (check.url ? `<a href="${esc(check.url)}" target="_blank" rel="noopener noreferrer">${esc(check.name)}</a>` : `<span>${esc(check.name)}</span>`) + (check.logPath ? ` <a href="${esc(check.logPath)}" target="_blank" rel="noopener noreferrer">Stored log</a>` : "")).join("")}</div>` : ""}</li>`;
    })
    .join("")}</ol></section>`;
}

function activityLog(key: string, run: StatusRun): string {
  return `<div class="log" data-log="${esc(key)}" data-follow="">${run.activity.map((line) => `<div class="ln ${esc(line.kind)}"><span class="ts">${esc(clock(line.at))}</span><span class="ty">${esc(line.kind)}</span><span class="tx">${esc(plainTask(line.text))}</span></div>`).join("")}</div>`;
}

/** The run of this attempt. An issue delegated twice has one run per Linear session. */
function itemRun(
  snapshot: IssueDetailResponse,
  item: StatusItem,
  others: readonly StatusItem[],
): StatusRun | undefined {
  if (item.runId) {
    const linked = snapshot.runs.find((run) => run.id === item.runId || inRun(run, item.runId!));
    if (linked) return linked;
  }
  const claimed = new Set(others.flatMap((other) => (other.runId ? [other.runId] : [])));
  return snapshot.runs
    .filter((run) => run.itemId === item.id && !claimed.has(run.id))
    .sort((left, right) => right.startedAt.localeCompare(left.startedAt))[0];
}

function attemptVerdict(
  snapshot: IssueDetailResponse,
  item: StatusItem,
  run: StatusRun | undefined,
): StatusVerdict | undefined {
  const verdicts = snapshot.verdicts.filter((entry) => entry.itemId === item.id);
  if (run === undefined) return verdicts.find((entry) => entry.runId === undefined);
  return verdicts.find((entry) =>
    entry.runId === undefined ? true : entry.runId === run.id || inRun(run, entry.runId),
  );
}

function inRun(run: StatusRun, id: string): boolean {
  return run.id === id || (run.attempts?.includes(id) ?? false);
}

/** `PAS-367-01M5…` is Paws's internal path id. People only see `PAS-367`. */
export function plainTask(text: string): string {
  return text.replace(/\b([A-Z][A-Z0-9]*-\d+)-[0-9A-HJKMNP-TV-Z]{26}\b/g, "$1");
}

const HOOK_EVENTS: Record<string, string> = {
  after_edit: "After a file edit",
  before_shell: "Before a shell command",
  before_tool: "Before a tool call",
  stop: "When the agent stops",
  session_start: "When a session starts",
};

export function runSetupSection(setup: StatusRunSetup): string {
  const skills = setup.skills.length
    ? `<ul class="run-setup-list" role="list" aria-label="Skills">${setup.skills
        .map(
          (skill) =>
            `<li class="run-setup-item"><b>${esc(skill.name)}</b><span class="mono" title="${esc(skill.version)}">${esc(skillVersionLabel(skill.version))}</span>${skill.installing ? '<span class="run-setup-note"><span class="tag running">Was installing</span><span class="muted">The run may have had the earlier version.</span></span>' : ""}</li>`,
        )
        .join("")}</ul>`
    : '<p class="muted">No registered skills.</p>';
  const hooks = setup.hooks.length
    ? `<ul class="run-setup-list" role="list" aria-label="Hooks">${setup.hooks
        .map(
          (hook) =>
            `<li class="run-setup-item"><b>${esc(hook.name)}</b><span class="muted">${esc(HOOK_EVENTS[hook.event] ?? hook.event)}</span></li>`,
        )
        .join("")}</ul>`
    : '<p class="muted">No hooks.</p>';
  return `<section class="run-setup" aria-labelledby="setup-heading"><h3 id="setup-heading">Skills and hooks</h3><div class="run-setup-group"><h4>Skills</h4>${skills}</div><div class="run-setup-group"><h4>Hooks</h4>${hooks}</div></section>`;
}

/** The client asks which controls apply; `data-version` and `data-no-controls` spare that question. */
function executionControls(item: StatusItem, run: StatusRun): string {
  return `<div id="execution-controls" data-item="${esc(run.itemId)}"${item.version === undefined ? "" : ` data-version="${item.version}"`}${item.noControls ? ' data-no-controls=""' : ""} hidden></div>`;
}

/** The run waits for its agent's usage limit to reset. Resume now and Stop sit beside the heading. */
function usagePauseSection(item: StatusItem, run: StatusRun, pause: StatusUsagePause): string {
  const at = utcClock(pause.resumeAt);
  return `<section class="usage-pause" aria-labelledby="usage-pause-heading">
    <div class="between"><h2 id="usage-pause-heading">Paused</h2>${executionControls(item, run)}</div>
    <div class="closeout-result usage-pause-card"><span class="result-icon" aria-hidden="true">II</span><div class="min-w-0"><p><b>${esc(pause.agent)} usage limit reached; resumes at ${esc(pause.resumeAt.slice(0, 10))} ${esc(at)} UTC.</b></p><p>The work so far is kept: branch, worktree and the agent conversation. At ${esc(at)} Paws continues the item${run.runner ? ` on runner ${esc(run.runner)}` : ""}.</p></div></div>
  </section>`;
}

function usageWaitLine(item: StatusItem): string {
  const wait = item.usageWait;
  if (!wait) return "";
  const until = wait.until
    ? ` until ${new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(wait.until))} ${utcClock(wait.until)} UTC`
    : "";
  const checked = wait.checkedAt ? ` (checked ${utcClock(wait.checkedAt)})` : "";
  return `<p class="sub" data-usage-wait>${esc(`Waiting for ${wait.agent}: usage limit reached${until}${checked}`)}</p>`;
}

function hostDiskFullNotice(item: StatusItem): string {
  if (!item.hostDiskFull) return "";
  return `<section class="closeout-result blocked" aria-labelledby="disk-${esc(item.id)}" data-host-disk-full><span class="result-icon" aria-hidden="true">!</span><div><h3 id="disk-${esc(item.id)}">${esc(item.hostDiskFull)}</h3><p>Paws retries when space is free.</p></div></section>`;
}

/** Where a queued item stands while every runner slot is busy. */
function queueNotice(item: StatusItem, generatedAt: string): string {
  if (item.state !== "queued") return "";
  const held = heldLine(item);
  const check = blockerCheck(item, generatedAt);
  if (!item.queue)
    return held
      ? `<section class="closeout-result queue-notice" aria-labelledby="queue-${esc(item.id)}"><span class="result-icon" aria-hidden="true">II</span><div><h3 id="queue-${esc(item.id)}">${esc(held)}</h3><p>It holds no runner slot while it waits.</p>${check}</div></section>`
      : "";
  const kind = item.queue.waitingFor?.kind ?? "slots";
  const detail =
    kind === "slots"
      ? `<p>${esc(item.queue.ownerCap ? `Waiting: ${capLine(item, item.queue.ownerCap)}. Paws starts ${item.id} when one of them finishes.` : `${held ? `${held}. ` : ""}Paws starts ${item.id} when a slot frees.`)} It holds no runner slot while it waits.</p>`
      : kind === "quota"
        ? `<p><a href="${esc(routeHref({ view: "settings", page: "agent-accounts" }))}">Manage agent accounts</a></p>`
        : "";
  return `<section class="closeout-result queue-notice" aria-labelledby="queue-${esc(item.id)}"><span class="result-icon" aria-hidden="true">${item.queue.position}</span><div><h3 id="queue-${esc(item.id)}">${esc(queueHeading(item.queue))}</h3>${detail}${check}</div></section>`;
}

function blockerCheck(item: StatusItem, generatedAt: string): string {
  if (item.held?.reason !== "blocked") return "";
  const checked = item.held.checkedAt
    ? `Blockers last checked ${ago(item.held.checkedAt, generatedAt)}`
    : "Blockers not checked yet";
  return `<div id="blocker-check" class="row wrap"><span class="muted" data-blocker-checked>${esc(`${checked}; checked every minute while blocked, every 5 minutes while Linear's request budget is low.`)}</span><button class="btn sm" type="button" data-check-blockers="${esc(item.id)}" hidden>Check blockers now</button><span class="muted" role="status" data-blocker-message></span></div>`;
}

/** The transcript and the run's own links, as one row of buttons above the log. */
function activityActions(transcriptHref: string | null, links: StatusLink[]): string {
  const transcript =
    transcriptHref === null
      ? ""
      : `<a class="btn" href="${esc(transcriptHref)}" target="_blank" rel="noopener">Open full agent transcript</a>`;
  const buttons = transcript + linkButtons(links);
  return buttons ? `<div class="row wrap">${buttons}</div>` : "";
}

function pageHeading(view: Route["view"]): string {
  return `<h1 class="sr-only">${PAGES[view].title}</h1>`;
}

function entityPicker(
  label: string,
  choices: { value: string; label: string }[],
  selected: string,
): string {
  if (!choices.length) return "";
  return `<label class="entity-picker"><span>${label}</span><select data-route-picker aria-label="${label}">${selected ? "" : '<option value="">Choose a result</option>'}${choices.map((choice) => `<option value="${esc(choice.value)}"${choice.value === selected ? " selected" : ""}>${esc(choice.label)}</option>`).join("")}</select></label>`;
}
