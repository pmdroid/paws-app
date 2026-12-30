import { localWorkspace } from "./workspace-identity";
import { historyButton, issueTimestamp, originalRequest } from "./issue-details";
import { issueProgress, hasConversation, progressHeader } from "./issue-tracker";
import { RULECHECK_RESULT_ID, RULECHECK_RESULT_LABEL } from "../rulecheck-report";
import {
  ISSUE_GROUPS,
  issueSearchText,
  issueBucket,
  issueGroup,
  NO_PROJECT_FILTER,
} from "./issue-filter";
export {
  issueFilterFromSearch,
  issueFilterSearch,
  issueRowMatches,
  issueSearchText,
  NO_PROJECT_FILTER,
} from "./issue-filter";
import parse from "html-react-parser";
import { renderToStaticMarkup } from "react-dom/server.browser";
import { viewOverview } from "./overview-view";
import {
  openDetail,
  pageHeading,
  renderBanner,
  renderPending,
  type RenderModel,
  type Rendered,
} from "./render-model";
export type { RenderModel } from "./render-model";
import { SETTINGS_PAGES, renderSettingsPage, shownSettingsPage } from "./settings-pages";
import { ITEM_STATES } from "../contract";
import type {
  IssueDetailResponse,
  ItemState,
  IssueListItem,
  IssueListResponse,
  MergeQueueResponse,
  StatusMergeEntry,
  StatusItem,
  StatusItemEvent,
  StatusLink,
  StatusRun,
  StatusRunSetup,
  StatusUsagePause,
  StatusVerdict,
} from "../contract";
import {
  ago,
  clock,
  clock24,
  esc,
  linkButtons,
  safeHref,
  queueHeading,
  capLine,
  heldLine,
  waitReason,
  skillVersionLabel,
  utcClock,
} from "./format";
import { routeHref, type Route } from "./route";
import { itemLabel, parseEngineUrl, plainTask } from "./format";
import { codeHostLabel } from "./running-code-host";
import { issueVmProperty } from "./issue-vms";
import {
  issueVmPageSlots,
  issueVmPageView,
  issueVmSetupSection,
  issueVmSetupView,
} from "./issue-vm-setup";
import {
  attemptsOf,
  checkFailed,
  shownAttempt,
  emptyCloseoutView,
  renderCloseoutChecks,
  sectionOpen,
  sectionToggle,
  type CloseoutView,
} from "./closeout";
import { renderRuleResults } from "./rules";
import { pastAgentName } from "./agents";
import { ciWaitLine } from "./closeout-activity";
import { issueChecks } from "./issue-view-checks";
import { closeoutSummary, isCloseoutQuestion } from "./closeout-section";
import { filedFromLine } from "./follow-ups";
import { resultsSection } from "./results";
import { ciMinutes, failedCiPanel, waitingCiPanel } from "./github-ci";
import { ciRunsSection, ciFailedWhilePending } from "./issue-ci";
import { issueMatchSection, reviewFindingsSection } from "./review-findings";
import {
  evidencePageHref,
  evidenceSlot,
  renderEvidenceGallery,
  renderEvidencePage,
  runEvidence,
} from "./evidence";
import { PAGES } from "./navigation";
import { renderMergeQueue } from "./merge-queue";
import { compactIssueAge, stateTimeBar } from "./state-times";
import { doingLabel, issueTimeLine, itemTimingDetail } from "./doing";
import { issuePhaseTimeHtml, phaseLine } from "./current-phase";
import { journey, journeyStepper } from "./journey";
import { issueStatus } from "./issue-status";
import { issueLayout, setupDisclosure, issueDialog, type IssueView } from "./issue-layout";
import { issuePropertiesList, issueRunList, issueUsage } from "./issue-sidebar";
import { steerFor, steerForm, transcriptPreview } from "./issue-transcript";
import { transcriptFilters } from "./transcript-filter";
import {
  currentHead,
  issueOutcome,
  keptDecisions,
  mergeProgress,
  outcomeSection,
} from "./issue-progress";
import { issueTimeCost, timeCostToggleKey } from "./issue-time-cost";
import { deadDeliveriesSection } from "./dead-deliveries";
import { visualReviewSection } from "./visual-review";
import { originLine, originMark } from "./work-origin";
import { NEW_WORK_PANEL, ISSUE_START_PANEL, workPanelButton } from "./work-panel";
import { LINK_ASK_ANCHORS, rememberLinkAskTarget, riskCarryOverCard } from "./link-ask";
import { issueLimits, issueQuestions, uniqueQuestions } from "./issue-questions";
import { renderIssueRelations } from "./issue-relations";
import { rememberQuestionTarget } from "./question-answer";
import { rememberSessionMessageTarget } from "./session-message";
import {
  detailLine,
  detailGlyph,
  requestSection,
  timeInState,
  untrustedFeedbackSection,
} from "./issue-detail";
import { riskCard } from "./risk";
import { runRouteValue } from "./run-route";
import { sessionSection } from "./session-section";
import { SPLIT_ANCHOR, splitCard } from "./issue-split";
import {
  splitBranch,
  splitParentStatus,
  splitRail,
  subIssueBackLink,
  subIssueSections,
} from "./issue-split-progress";
import { dashboardPath } from "../../../dashboard-links";

import {
  filterChip,
  filterField,
  filterTab,
  gridRow,
  groupHeader,
  settingsRow,
  statusGlyph,
  toolbar,
} from "./ui/design-markup";

const FINDINGS_ROOT = '<div id="findings-page"></div>';
const PAGE_ROOTS: Partial<Record<Route["view"], string>> = {
  notebooks: '<div id="notebooks-page"></div>',
};

export function render(model: RenderModel): Rendered {
  const route = model.route;
  const settingsPage = shownSettingsPage(route);
  const pageTitle = settingsPage
    ? SETTINGS_PAGES.find((page) => page.id === settingsPage)!.name
    : PAGES[model.route.view].title;
  const title = `Paws status · ${pageTitle}`;
  return {
    top: "",
    banner: renderBanner(model),
    content:
      model.route.view === "question"
        ? renderPending(model)
        : model.route.view === "runners"
          ? '<div id="runner-settings"></div>'
          : model.route.view === "findings"
            ? FINDINGS_ROOT
            : PAGE_ROOTS[model.route.view]
              ? PAGE_ROOTS[model.route.view]!
              : settingsPage
                ? renderSettingsPage(
                    settingsPage,
                    route.view === "workspace" ? route.plugin : undefined,
                  )
                : model.route.view === "evidence"
                  ? renderEvidence(model)
                  : model.route.view === "overview"
                    ? model.overview
                      ? renderToStaticMarkup(
                          viewOverview(model.overview, model.setup, parse, model.overviewSelection),
                        )
                      : renderPending(model)
                    : model.route.view === "mergeQueue"
                      ? viewMergeQueue(model)
                      : model.phase !== "loading" && openDetail(model)
                        ? issuePage(
                            model.issue!,
                            model.closeout ?? emptyCloseoutView(),
                            model.engineUrl,
                            model.issueViewMode,
                            model.issueFullTranscript,
                            model.issueRailDefault,
                          )
                        : model.phase !== "loading" && model.issues && route.view === "issues"
                          ? viewIssues(model.issues, route.id, model.mergeQueue, model.backlog)
                          : renderPending(model),
    title,
  };
}

function viewMergeQueue(model: RenderModel): string {
  const queue = model.mergeQueue;
  if (!queue || model.phase === "loading") return renderPending(model);
  return renderMergeQueue(queue, model.mergeLanes);
}

function renderEvidence(model: RenderModel): string {
  const route = model.route;
  if (route.view !== "evidence") return renderPending(model);
  const info = model.mediaInfo ?? new Map();
  if (route.id === null)
    return model.evidenceList ? renderEvidenceGallery(model.evidenceList) : renderPending(model);
  if (model.evidence?.evidence.id === route.id)
    return renderEvidencePage(model.evidence, info, model.engineUrl);
  if (model.missingEvidence === route.id) return renderEvidencePage(null, info, model.engineUrl);
  return renderPending(model);
}

function viewIssues(
  list: IssueListResponse,
  id: string | null,
  merge?: MergeQueueResponse | null,
  backlog = "",
): string {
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
  if (selected) return issuePending();

  const phases = new Map(merge?.issues.map((item) => [item.id, item.mergePhase]));
  const waits = new Map(merge?.entries.map((entry) => [entry.itemId, entry]));
  const issues = list.issues.map((item) => ({ ...item, mergePhase: phases.get(item.id) }));
  const waitsForCi = issues.some((item) => issueGroup(item) === "ci");
  const archived = (item: IssueListItem) => item.archivedAt !== undefined;
  const tabs = ISSUE_TABS.map(([state, label]) =>
    filterTab({
      label,
      count: issues.filter((item) =>
        state === "archived"
          ? archived(item)
          : !archived(item) &&
            (state === "all" ||
              (state === "ci" ? issueGroup(item) === "ci" : issueBucket(item) === state)),
      ).length,
      active: state === "all",
      hidden: state === "ci" && !waitsForCi,
      ...{ "data-action": "issue-filter", "data-issue-filter": state },
    }),
  ).join("");
  const projects = new Map<string, string>();
  const agents = new Map<string, string>();
  for (const item of list.issues) {
    if (item.project) projects.set(item.project.id, item.project.name);
    if (item.agent) agents.set(item.agent, pastAgentName(item.agent));
  }
  if (projects.size && (backlog || list.issues.some((item) => !item.project)))
    projects.set(NO_PROJECT_FILTER, "No project");
  const chips =
    issuePicker("project", projects) +
    issuePicker("agent", agents) +
    (list.issues.length
      ? filterChip("+ Mine", {
          "aria-label": "Mine",
          "aria-pressed": false,
          ...{ "data-action": "issue-owner", "data-issue-owner": "mine" },
        })
      : "");
  const search = filterField({
    id: "issue-search",
    label: "Filter issues",
    autoComplete: "off",
    "aria-keyshortcuts": "/",
    ...{ "data-issue-search-field": "" },
  });
  const columns = ["", "ID", "Title", "Project", "Agent", "Status detail", "", "Age"]
    .map((label) => `<span role="columnheader">${label}</span>`)
    .join("");
  const groups = ISSUE_GROUPS.map(([key, name, state]) => {
    const items = issues.filter((item) => issueGroup(item) === key);
    if (!items.length) return "";
    const current = items.filter((item) => !archived(item));
    const more =
      key === "done"
        ? gridRow(
            { className: "issue-columns", hidden: true },
            '<button class="issue-more" type="button" data-action="issue-more" aria-expanded="false"></button>',
          )
        : "";
    return `<section role="rowgroup" data-issue-group="${key}"${current.length ? "" : " hidden"}>
      ${groupHeader({ state, name, count: current.length })}
      ${items.map((item) => issueRow(list.generatedAt, item, waits, merge?.generatedAt)).join("")}
      ${more}
    </section>`;
  }).join("");
  const actions = `${workPanelButton(ISSUE_START_PANEL, "Start from an issue")}${workPanelButton(NEW_WORK_PANEL, "New work", "c")}`;
  const head = toolbar(
    "Issues",
    tabs,
    `<div class="issue-chips">${chips}</div>${search}<div class="issue-actions-bar">${actions}</div>`,
  );
  if (!list.issues.length && !backlog)
    return `<div class="issue-list">${head}<div class="issue-filter-empty"><b>No issues yet</b><p>Work appears here as soon as Paws has it, grouped by what needs you first.</p></div></div>`;
  return `<div class="issue-list">${head}
    <div class="issue-table"><div class="issue-grid" role="table" aria-label="Issues">${gridRow({ className: "issue-columns", columnHead: true, role: "row" }, columns)}${groups}${backlog}</div>
    ${list.issues.some((item) => item.archivable) ? BULK_BAR : ""}</div>
    <p class="issue-filter-empty" hidden>No issues match this filter.</p></div>`;
}

const BULK_BAR = `<div class="issue-bulk" data-issue-bulk-bar hidden><div class="issue-bulk-controls">
  <button class="btn sm" type="button" data-action="issue-bulk" data-issue-bulk="archive" hidden>Archive selected</button>
  <button class="btn sm" type="button" data-action="issue-bulk" data-issue-bulk="restore" hidden>Restore selected</button>
  <p class="issue-bulk-result muted" role="status" data-issue-bulk-result hidden><span data-issue-bulk-text></span> <button class="btn sm ghost" type="button" data-action="issue-bulk-retry" hidden>Retry failed</button></p>
</div></div>`;

function issuePending(): string {
  return `${pageHeading("issues")}<div class="empty" role="status">Loading issue…</div>`;
}

const ISSUE_TABS = [
  ["all", "All"],
  ["active", "Active"],
  ["ci", "Waiting for CI"],
  ["needs", "Needs you"],
  ["backlog", "Backlog"],
  ["done", "Done"],
  ["archived", "Archived"],
] as const;

function issuePicker(kind: "project" | "agent", choices: Map<string, string>): string {
  if (!choices.size) return "";
  const label = kind === "project" ? "Project" : "Agent";
  const id = `issue-${kind}`;
  const options = [...choices]
    .sort(([aId, a], [bId, b]) => a.localeCompare(b) || aId.localeCompare(bId))
    .map(([value, name]) => `<option value="${esc(value)}">${esc(name)}</option>`)
    .join("");
  const select = `<select id="${id}" data-issue-${kind}-filter aria-label="Filter by ${kind}"><option value="">Any ${kind}</option>${options}</select>`;
  return `${filterChip(`+ ${label}`, { id: `${id}-chip`, popoverTarget: `${id}-picker` })}
    <div class="issue-picker" id="${id}-picker" popover>${settingsRow({ label, controlId: id }, select)}</div>`;
}

export function issueHeader(snapshot: IssueDetailResponse) {
  const item = snapshot.issue;
  const run =
    item.state === "queued" ? undefined : itemRun(snapshot, item, snapshot.earlierSessions);
  return progressHeader(snapshot, run, attemptVerdict(snapshot, item, run));
}
export function issueStatusText(
  item: IssueListItem & { mergePhase: StatusItem["mergePhase"] },
  waits: ReadonlyMap<string, StatusMergeEntry>,
  ciGeneratedAt: string,
): string {
  const phase = item.currentPhase;
  const entry = waits.get(item.id);
  const pull = item.pullNumber ? `#${item.pullNumber}` : "";
  const legacy =
    (item.blockers.length && (!item.held || item.held.reason === "blocked")
      ? `Blocked by ${item.blockers.join(", ")}`
      : waitReason(item)) ??
    item.doing?.question ??
    (item.doing?.stalled ? "No live work" : doingLabel(item));
  switch (issueGroup(item)) {
    case "needs":
      return item.doing?.question ?? phase?.text ?? legacy ?? itemLabel(item.state);
    case "ci": {
      const ci = entry?.ciWait;
      return ci
        ? `Waiting for CI · ${ci.passed} of ${ci.total} checks · ${ciMinutes(ci.startedAt ?? entry.acceptedAt, ciGeneratedAt)} min`
        : "Waiting for CI";
    }
    case "merge": {
      const position = entry?.position ?? null;
      const ahead =
        entry?.after?.itemId ??
        (position !== null && position > 1
          ? [...waits.values()].find(
              (other) => other.repository === entry?.repository && other.position === position - 1,
            )?.itemId
          : undefined);
      const text =
        phase?.kind === "working"
          ? phase.text
          : ahead
            ? `behind ${ahead}`
            : (phase?.text ?? legacy ?? itemLabel(item.state));
      return [pull, text].filter(Boolean).join(" · ");
    }
    case "done":
      return item.state === "merged"
        ? ["Merged", pull].filter(Boolean).join(" ")
        : (phase?.text ?? itemLabel(item.state));
    default:
      return phase?.text ?? legacy ?? itemLabel(item.state);
  }
}

function issueRow(
  generatedAt: string,
  item: IssueListItem & { mergePhase: StatusItem["mergePhase"] },
  waits: ReadonlyMap<string, StatusMergeEntry>,
  ciGeneratedAt = generatedAt,
): string {
  const ci = issueGroup(item) === "ci";
  const waiting = issueGroup(item) === "needs" || item.doing?.kind === "person";
  const status = issueStatusText(item, waits, ciGeneratedAt);
  const now = Date.parse(generatedAt);
  const age = compactIssueAge(item, now);
  const href = routeHref({ view: "issues", id: item.id });
  const phase = item.currentPhase;
  const live = phase?.kind === "working" || phase?.kind === "waiting";
  const state: ItemState = item.doing?.stalled && !live ? "stopped" : item.state;
  const time =
    phase && !ci && issueGroup(item) !== "done" ? issuePhaseTimeHtml(phase, generatedAt) : "";
  const full =
    phase && !ci
      ? phase.text === status
        ? phaseLine(phase, generatedAt)
        : `${status} · ${phaseLine(phase, generatedAt)}`
      : status;
  const detail = time
    ? `<span class="phase-text">${esc(status)}</span><span class="phase-time">${time}</span>`
    : esc(status);
  const isArchived = item.archivedAt !== undefined;
  const pick = item.archivable
    ? `<input type="checkbox" data-action="issue-pick" data-issue-pick="${esc(item.id)}" aria-label="Select ${esc(item.id)}">`
    : "";
  const archiveAction = item.archivable
    ? isArchived
      ? `<button class="btn sm ghost" type="button" data-action="work-archive" data-work-archive="restore" data-work-item="${esc(item.id)}" data-version="${item.version ?? ""}">Restore</button>`
      : `<button class="btn sm ghost" type="button" data-action="work-archive" data-work-archive="archive" data-work-item="${esc(item.id)}" data-version="${item.version ?? ""}">Archive</button>`
    : "";
  return gridRow(
    {
      className: "issue-columns issue-row",
      role: "row",
      hidden: isArchived,
      ...{
        "data-issue-state": issueBucket(item),
        "data-issue-id": item.id,
        "data-issue-project": item.project?.id ?? NO_PROJECT_FILTER,
        "data-issue-agent": item.agent ?? "",
        "data-issue-owner-id": item.ownerId,
        "data-issue-search": issueSearchText(item),
        ...(isArchived ? { "data-issue-archived": "true" } : {}),
        ...(item.archivable
          ? { "data-issue-archivable": "true", "data-issue-version": String(item.version ?? "") }
          : {}),
      },
    },
    `
    <span role="cell">${ci ? `<span class="issue-ci-status">${statusGlyph({ state: "verifying", glyphOnly: true, label: "Waiting for CI" })}</span>` : statusGlyph({ state, glyphOnly: true })}</span>
    <span role="cell" class="issue-id"><a href="${href}" data-issue-link data-issue-open>${esc(item.id)}</a></span>
    <span role="cell" class="issue-title" title="${esc(item.title)}"><a href="${href}" tabindex="-1" data-issue-link>${esc(item.title)}</a>${originMark(item)}</span>
    <span role="cell" class="issue-meta" title="${esc(item.project?.name ?? "")}">${esc(item.project?.name ?? "—")}</span>
    <span role="cell" class="issue-meta">${esc(item.agent ? pastAgentName(item.agent) : "—")}</span>
    <span role="cell" class="issue-detail${time ? " phase-cell" : ""}${waiting ? " issue-wait" : ""}" title="${esc(full)}" data-wait-reason>${detail}</span>
    <span role="cell" class="issue-action">${pick}${archiveAction}</span>
    <span role="cell" class="issue-age" title="${esc(itemTimingDetail(item, now) ?? age)}">${age}</span>`,
  );
}

function issueLinks(ids: readonly string[], separator = ""): string {
  return ids
    .map((id) => `<a href="${routeHref({ view: "issues", id })}">${esc(id)}</a>`)
    .join(separator);
}

export function inboxConversation(snapshot: IssueDetailResponse, view: CloseoutView) {
  return issuePage(snapshot, view, null, "simple", false, true, true);
}

function issuePage(
  snapshot: IssueDetailResponse,
  closeout: CloseoutView,
  engineUrl: string | null,
  mode?: RenderModel["issueViewMode"],
  full = false,
  railDefault = true,
  reader = false,
): string {
  const item = snapshot.issue;
  const preview = snapshot.preview;
  const previewLink =
    preview && safeHref(preview.url)
      ? `<div id="live-preview" class="issue-status-row"><a class="btn compact" target="_blank" rel="noopener noreferrer" href="${esc(preview.url)}">Open live preview</a>${preview.head ? `<button type="button" class="btn compact" data-approve-preview="${esc(JSON.stringify(preview))}">Approve ${esc(preview.head.slice(0, 7))}</button>` : ""}</div>`
      : "";
  const itemSession = item.session?.id ?? item.runId ?? item.workItemId ?? "";
  for (const question of snapshot.questions) {
    const sessionId = question.runId || itemSession;
    const revision =
      snapshot.split?.questionId === question.id ? snapshot.split.revision : undefined;
    rememberQuestionTarget({
      ...question,
      sessionId,
      ...(revision === undefined ? {} : { revision }),
    });
    if (question.linkAsk) rememberLinkAskTarget({ ...question, sessionId });
  }
  for (const child of snapshot.split?.children ?? []) {
    for (const question of child.questions ?? []) {
      const sessionId = question.runId || "";
      rememberQuestionTarget({ ...question, sessionId });
      if (question.linkAsk) rememberLinkAskTarget({ ...question, sessionId });
    }
  }
  if (snapshot.session?.messageItemId)
    rememberSessionMessageTarget(snapshot.session.messageItemId, { sessionId: itemSession });
  const activeCheck =
    item.state === "running" && !item.currentPhase
      ? snapshot.agentChecks?.find((check) => check.state === "running")
      : undefined;
  const familyStatus = splitParentStatus(snapshot.split);
  const splitParked =
    familyStatus !== null && (item.state === "completed" || item.state === "merged");
  const status = splitParked
    ? `${detailGlyph(familyStatus.glyph)}<span>${esc(familyStatus.label)}</span>`
    : item.mergePhase === "ci"
      ? waitingCiStatus()
      : activeCheck
        ? `${detailGlyph(item.state)}<span>Waiting for ${esc(activeCheck.id)} (${esc(checkElapsed(activeCheck.startedAt, snapshot.generatedAt))})</span>`
        : detailGlyph(item.state, true);
  const earlier = snapshot.earlierSessions;
  // Why: A queued retry still owns its previous evidence, but its previous run is not the current conversation.
  const recorded = itemRun(snapshot, item, earlier);
  const run = item.state === "queued" ? undefined : recorded;
  const verdict = attemptVerdict(snapshot, item, run);
  const vmSetup = issueVmSetupView({
    state: item.state,
    issueVm: snapshot.issueVm,
    attempts: snapshot.issueVmAttempts ?? [],
    run,
    generatedAt: snapshot.generatedAt,
  });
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
  const ciWait =
    item.mergePhase === "ci"
      ? snapshot.mergeQueue.find((entry) => entry.itemId === item.id)?.ciWait
      : undefined;
  const ciRound =
    now.step === "fixing" &&
    item.timeline?.findLast((event) => event.kind === "restart")?.reason === "ci"
      ? snapshot.ciRounds.findLast(
          (round) =>
            round.itemId === item.id &&
            (run === undefined || round.runId === null || inRun(run, round.runId)),
        )
      : undefined;
  const failedCi =
    ciRound?.next === "agent" ? ciRound.checks.filter((check) => check.state === "failed") : [];
  const time = issueTimeLine(item, Date.parse(snapshot.generatedAt));
  const itemQuestions = snapshot.questions.filter((question) => question.itemId === item.id);
  const asked = uniqueQuestions(
    itemQuestions.filter(
      (question) =>
        (run === undefined || question.runId === null || inRun(run, question.runId)) &&
        !item.visualReviews?.some((review) => review.questionId === question.id),
    ),
  );
  const tracker = item.source?.label ?? null;
  const delegated = item.stateTimes?.since;
  const split = snapshot.split;
  const splitQuestion =
    split?.questionId == null
      ? undefined
      : asked.find((question) => question.id === split.questionId);
  const splitHtml = split
    ? splitCard({
        split,
        identifier: item.id,
        ...(split.status === "asked" && !split.stale && splitQuestion
          ? { question: splitQuestion }
          : {}),
        tracker,
      })
    : "";
  const looseSplit = splitQuestion ? "" : splitHtml;
  const openQuestion = asked[0];
  const waitingReview =
    item.state === "awaiting_input" && item.visualReviews?.at(-1)?.state === "waiting";
  const action = openQuestion?.linkAsk
    ? `#${LINK_ASK_ANCHORS[openQuestion.linkAsk.kind]}`
    : openQuestion && openQuestion === splitQuestion
      ? `#${SPLIT_ANCHOR}`
      : openQuestion
        ? "#issue-questions"
        : waitingReview
          ? "#issue-visual-review"
          : "#issue-closeout";
  const closeoutBlocked =
    verdict &&
    (verdict.decision === "blocked" || verdict.decision === "exhausted") &&
    item.state !== "merged" &&
    item.state !== "completed";
  const decision = asked.find(isCloseoutQuestion);
  const decisionHref = decision?.linkAsk
    ? `#${LINK_ASK_ANCHORS[decision.linkAsk.kind]}`
    : decision
      ? "#issue-questions"
      : "";
  const failedChecks = closeoutBlocked
    ? attemptsOf(verdict).at(-1)!.checks.filter(checkFailed)
    : [];
  const failed =
    failedChecks.find((check) => check.id === verdict?.failingCheck) ?? failedChecks[0];
  const decisionCard = openQuestion?.linkAsk?.kind === "bypass" && openQuestion.linkAsk.bypass;
  const blocking = decisionCard
    ? ""
    : closeoutBlocked
      ? `<aside class="issue-blocking">${detailGlyph("needs_human")}<div><strong>Closeout needs a decision</strong><p>${failed?.id === RULECHECK_RESULT_ID ? `${RULECHECK_RESULT_LABEL}: ${esc(failed.detail ?? "")}` : failed ? `<code>${esc(failed.id)}</code> failed${failed.detail ? `: ${esc(failed.detail)}` : "."}` : esc(plainTask(verdict.summary))}</p><a href="${decisionHref || "#issue-closeout"}">${decisionHref ? "Review decision" : "Review Closeout"}</a></div></aside>`
      : openQuestion || waitingReview
        ? `<aside class="issue-blocking">${detailGlyph("needs_human")}<div><strong>Waiting for your input</strong><p>${esc(plainTask(openQuestion?.title ?? now.reason))}</p><a href="${action}">Review request</a></div></aside>`
        : "";
  if (mode) {
    const detailed = mode === "detailed";
    const layoutStatus: ReturnType<typeof issueStatus> = splitParked
      ? familyStatus
      : issueStatus({
          item,
          run,
          journey: now,
          needsPerson: asked.length > 0 || waitingReview,
          verdict: verdict?.decision,
        });
    // Invariant: While the issue VM is set up, the VM view replaces agent work: no agent work shows before the VM's runner is online and the agent starts.
    const vmPage = vmSetup?.settingUp
      ? issueVmPageView({
          state: item.state,
          issueVm: snapshot.issueVm,
          attempts: snapshot.issueVmAttempts ?? [],
          run,
          generatedAt: snapshot.generatedAt,
          timeline: item.timeline,
          stateTimes: item.stateTimes,
        })
      : null;
    const titleLink = item.pr && safeHref(item.pr.url);
    const current = splitParked
      ? familyStatus.label
      : (item.currentPhase?.text ?? (ciWait ? "Waiting for CI" : now.headline));
    const evidence = recorded ? runEvidence(snapshot, recorded.id) : [];
    const guidance = asked.find((question) => !isCloseoutQuestion(question));
    const progress = mergeProgress({
      item,
      verdict,
      entry: snapshot.mergeQueue.find((entry) => entry.itemId === item.id),
      ciRounds: snapshot.ciRounds.filter(
        (round) =>
          round.itemId === item.id &&
          (run === undefined || round.runId === null || inRun(run, round.runId)),
      ),
      outcome: snapshot.mergeHistory.findLast(
        (outcome) => outcome.itemId === item.id && outcome.outcome === "merged",
      ),
      question: guidance,
      questionHref: guidance?.linkAsk
        ? `#${LINK_ASK_ANCHORS[guidance.linkAsk.kind]}`
        : "#issue-questions",
    });
    const mergeEntry = snapshot.mergeQueue.find((entry) => entry.itemId === item.id);
    const outcome = issueOutcome({
      item,
      verdict,
      entry: mergeEntry,
      steps: progress,
      outcome: snapshot.mergeHistory.findLast(
        (entry) => entry.itemId === item.id && entry.outcome === "merged",
      ),
    });
    const checks = issueChecks({
      snapshot,
      item,
      verdict,
      view: closeout,
      engineUrl,
      detailed,
      context: {
        head: currentHead(item, verdict),
        evidence,
        decisionHref,
        decisions: keptDecisions(item, verdict ? attemptsOf(verdict).at(-1) : undefined),
      },
      steps: progress,
      open: (key, fallback) => sectionOpen(closeout, key, fallback),
    });
    const verified = progress.find((step) => step.kind === "verified" && step.state === "current");
    const settled = item.state === "merged" || item.state === "completed";
    const splitInline = splitQuestion && splitHtml ? splitHtml : "";
    const asks = `${issueQuestions(
      item.id,
      asked.filter((question) => !(splitInline && question === splitQuestion)),
      {
        tracker,
        open: itemQuestions,
        inline: !vmPage && !splitParked,
        transcript: !vmPage && !splitParked,
      },
    )}${splitInline}${looseSplit}`;
    const latest = historyEvents(item, run).slice(-3).reverse();
    const recent = latest.length
      ? `<section class="issue-line-section issue-mode-recent" id="issue-recent" aria-label="Recent activity"><h2>Recent activity</h2>${latest
          .map(([at, label]) => `<div>${timelineTime(at)}<span>${esc(label)}</span></div>`)
          .join("")}</section>`
      : "";
    const direct =
      detailed && evidence.length
        ? `<div class="row wrap issue-mode-links">${evidence
            .map(
              (entry) =>
                `<a href="${esc(evidencePageHref(entry.id))}">${esc(entry.displayName)}</a>`,
            )
            .join("")}</div>`
        : "";
    const steer =
      !run && item.state === "queued" && !item.noControls && snapshot.session?.messageItemId
        ? {
            itemId: snapshot.session.messageItemId,
            prompt: "Add instructions",
            reason: "",
            placeholder: "Add instructions for the agent…",
          }
        : steerFor({
            inline: true,
            status: layoutStatus.kind,
            item: item.state,
            run: run?.state,
            messageItemId: snapshot.session?.messageItemId,
            conflict:
              now.step === "fixing" &&
              item.timeline?.findLast((event) => event.kind === "restart")?.reason === "conflict",
          });
    const setup = setupDisclosure({
      vm: issueVmSetupSection(vmSetup, detailed),
      checks: checks.agent,
      counts: snapshot.agentChecks ?? [],
      key: `setup:${item.id}`,
      expanded: sectionOpen(
        closeout,
        `setup:${item.id}`,
        Boolean(vmSetup?.failed || snapshot.agentChecks?.some((check) => check.state !== "passed")),
      ),
    });
    const showProgress = !splitParked && !full;
    const waiting = !run && item.state !== "planning" && item.state !== "running";
    const requestKey =
      "issue-request:" + item.id + (waiting ? ":waiting" : ":run:" + (run?.id ?? item.attempts));
    const requestOpen = sectionOpen(closeout, requestKey, waiting);
    const transcript =
      !full && !asks && !hasConversation(snapshot, run)
        ? ""
        : transcriptPreview({
            run,
            filters: transcriptFilters(),
            questions: asks,
            working: false,
            setup: "",
            setupAt: snapshot.agentChecks?.reduce(
              (lastCheckAt, check) =>
                Math.max(lastCheckAt, Date.parse(check.finishedAt ?? check.startedAt)),
              0,
            ),
            checks: "",
            session: snapshot.session,
            disconnected: layoutStatus.kind === "unavailable",
            transcriptHref: null,
            open: (key, fallback) => sectionOpen(closeout, key, fallback),
            plain: plainTask,
            full,
          });
    const restart = "Start it again to continue.";
    let simple = "";
    const line = (lead: string, text: string) => {
      simple = `<p class="issue-next" data-issue-next="${layoutStatus.kind}"><strong>${esc(lead)}</strong>${text ? ` ${esc(text)}` : ""}</p>`;
      return "";
    };
    const lastSignal = item.currentPhase?.lastSignalAt;
    const panel = splitParked
      ? ""
      : layoutStatus.kind === "decision"
        ? asks && !waitingReview
          ? ""
          : blocking || line("Paws is waiting for your decision.", "It is below.")
        : layoutStatus.kind === "failed"
          ? `<aside class="issue-blocking" data-issue-next="failed">${detailGlyph("needs_human")}<div><strong>Work failed</strong><p>${esc(
              verdict?.decision === "rejected"
                ? plainTask(verdict.summary) || "Closeout rejected the work."
                : `Execution stopped with an error and has nothing to ask. ${restart}`,
            )}</p></div></aside>`
          : layoutStatus.kind === "paused"
            ? line(
                "Paused.",
                run?.usagePause
                  ? now.reason
                  : "The branch, worktree and agent conversation are kept. Resume to continue.",
              )
            : layoutStatus.kind === "stopped"
              ? line("Stopped.", `Execution stopped and the branch is kept. ${restart}`)
              : layoutStatus.kind === "unavailable"
                ? `<p class="issue-next" data-issue-next="unavailable"><strong>Status unavailable.</strong> ${esc(
                    `No current activity reported${lastSignal ? `; last signal ${ago(lastSignal, snapshot.generatedAt)}` : ""}.`,
                  )} <a class="issue-text-action" href="${esc(routeHref({ view: "runners", id: null }))}">Check runners</a></p>`
                : layoutStatus.kind !== "done" && ciWait
                  ? waitingCiPanel(ciWait, snapshot.generatedAt)
                  : layoutStatus.kind !== "done" && failedCi.length && ciRound
                    ? failedCiPanel(ciRound, failedCi, snapshot.generatedAt)
                    : layoutStatus.kind !== "done" && verified
                      ? line(`${verified.title}.`, verified.detail)
                      : layoutStatus.kind === "working"
                        ? ""
                        : line("No action needed.", now.reason);
    const next = `${!settled && run?.usagePause ? usagePauseSection(item, run, run.usagePause) : ""}${panel}`;
    const costsOpen = sectionOpen(closeout, timeCostToggleKey(item.id, mode), false);
    const summary = `${originLine(item, snapshot.generatedAt)}${
      issueTimeCost(snapshot.timeCost, {
        view: mode,
        itemId: item.id,
        open: costsOpen,
        setup: { view: vmSetup, phase: snapshot.issueVm?.phase ?? null },
      }) || '<div id="issue-costs" hidden></div>'
    }`;
    const diagnostics = detailed
      ? `${riskCard(snapshot.risk)}${verdict ? reviewFindingsSection(verdict, closeout) : ""}`
      : "";
    const session =
      !run && !steer ? "" : sessionSection(snapshot.session, { form: !steer, history: false });
    const events = detailed && recent ? historySection(snapshot, item, run, closeout, null) : "";
    const historyBody = `${events || recent}${diagnostics}${steer ? session : ""}`;
    const history = historyBody ? issueDialog("issue-history", "Run history", historyBody) : "";
    const conversation =
      !transcript && !steer
        ? ""
        : `<div class="issue-conversation">${transcript}${steerForm(steer)}</div>`;
    if (reader) return conversation;
    return `${pageHeading("issues")}${issueLayout({
      preview: previewLink,
      view: mode,
      full,
      id: item.id,
      title: item.title,
      status: layoutStatus,
      current,
      details: {
        mobile: !railDefault,
        rail: railDefault,
        request: full ? "" : originalRequest(snapshot.request, requestKey, requestOpen),
        decisionHref:
          (openQuestion || waitingReview) && layoutStatus.kind === "decision" ? action : "",
      },
      back: subIssueBackLink(snapshot),
      stages:
        splitParked && snapshot.split
          ? `<strong class="issue-family-status">${esc(current)}</strong>${splitBranch(snapshot.split)}`
          : "",
      simple: showProgress ? "" : simple,
      next: showProgress
        ? issueProgress(snapshot, run, verdict, localWorkspace()) +
          (outcome || layoutStatus.kind === "failed" ? "" : next) +
          (setup || verdict
            ? `<div class="work-evidence">${setup}${verdict ? checks.main : ""}</div>`
            : "")
        : outcome || full
          ? ""
          : next,
      controls: settled || run?.usagePause ? "" : executionControls(item),
      main: splitParked
        ? asks
        : `${subIssueSections(snapshot)}${mcpStartRequestSlot(item)}${item.state === "merge_queue" && outcome?.kind === "queue" ? "" : outcomeSection(outcome)}${hostDiskFullNotice(item)}${usageWaitLine(item)}
        ${issueMatchSection(verdict?.issueMatch)}
        ${conversation}
        ${untrustedFeedbackSection(snapshot.untrustedFeedback, snapshot.generatedAt)}
        <div id="issue-visual-review">${visualReviewSection(snapshot, item, engineUrl, run?.itemId)}</div>
        ${!titleLink || item.state === "merged" || item.state === "completed" || (snapshot.followUps?.length ?? 0) ? resultsSection(snapshot, item, { pull: !outcome }) : ""}
        ${localChangeSlot(snapshot, item)}${history}${direct}${steer ? "" : session}${workFilesSlot(snapshot)}${renderIssueRelations(item.id, item.relations)}`,
      rail: issueRail(snapshot, {
        run,
        timestamp: issueTimestamp(
          startedLine(
            run?.startedAt ?? delegated,
            run ? "Started" : "Requested",
            snapshot.generatedAt,
          ),
        ),
        extras: full
          ? ""
          : '<div data-issue-slot="summary">' +
            summary +
            "</div>" +
            issueActions(
              item,
              visibilityControl(snapshot) +
                (!splitParked && !vmPage && history ? historyButton() : ""),
            ),
        family: splitRail(snapshot),
        limits: issueLimits(asked),
        checks: checks.rail,
        mode,
        costsOpen,

        closeout,
      }),
      ...(!showProgress &&
        vmPage &&
        issueVmLayout(issueVmPageSlots(vmPage, detailed), snapshot, item, asks)),
    })}`;
  }
  const closeoutHtml = closeoutSection(
    snapshot,
    item,
    verdict,
    run,
    closeout,
    engineUrl,
    closeoutBlocked ? decisionHref : "",
  );
  const verification = closeoutHtml + ciRunsSection(snapshot.ciRuns);
  return `${pageHeading("issues")}<article class="issue-page">
    <div class="issue-document">
    <nav class="crumbs" aria-label="Breadcrumb" hidden><a href="${routeHref({ view: "issues", id: null })}">Issues</a></nav>
    <header class="issue-heading">
      <div class="issue-id-row"><span class="lin-id">${esc(item.id)}</span>${status}${delegated ? `<span>${esc(ago(delegated, snapshot.generatedAt).replace(/ ago$/, ""))} since delegated</span>` : ""}${issueActions(item, visibilityControl(snapshot))}</div>
      <h1 class="issue-title">${esc(item.title)}</h1>${originLine(item, snapshot.generatedAt)}
      ${previewLink}
      <p id="issue-costs" class="mt-2 text-xs tabular-nums text-muted-foreground" hidden></p>
    </header>
    ${journeyStepper(closeoutBlocked ? { ...now, reason: "" } : now, {
      showActivity: !decisionCard,
      queue: item.mergeQueue?.position,
      timeline: item.timeline,
      delegated: delegated ? ago(delegated, snapshot.generatedAt) : undefined,
      closeout: verdict?.decision,
      ciWait,
      ciFailed: failedCi.length,
      generatedAt: snapshot.generatedAt,
      merged: item.state !== "completed",
      phase: item.currentPhase,
    })}
    ${ciWait ? waitingCiPanel(ciWait, snapshot.generatedAt) : ciRound && failedCi.length ? failedCiPanel(ciRound, failedCi, snapshot.generatedAt) : ""}
    ${blocking}
    ${mcpStartRequestSlot(item)}
    ${closeoutBlocked && !decisionCard ? verification : ""}
    ${hostDiskFullNotice(item)}
    ${usageWaitLine(item)}
    ${queueNotice(item)}
    ${issueVmSetupSection(vmSetup, false)}
    ${requestSection(snapshot.request)}${deadDeliveriesSection(snapshot, item.id)}
    ${untrustedFeedbackSection(snapshot.untrustedFeedback, snapshot.generatedAt)}
    ${issueQuestions(
      item.id,
      asked.filter((question) => !(splitQuestion && splitHtml && question === splitQuestion)),
      { tracker, open: itemQuestions },
    )}${splitQuestion && splitHtml ? splitHtml : ""}${looseSplit}${issueLimits(asked)}
    <div id="issue-visual-review">${visualReviewSection(snapshot, item, engineUrl, run?.itemId)}</div>
    ${verdict && (!closeoutBlocked || decisionCard) ? verification : ""}
    ${resultsSection(snapshot, item)}
    ${verdict ? "" : verification}
    ${(verdict && run) || !recorded ? "" : evidenceSlot(snapshot, recorded.id)}
    ${sessionSection(snapshot.session)}
    ${localChangeSlot(snapshot, item)}
    ${workFilesSlot(snapshot)}
    ${renderIssueRelations(item.id, item.relations)}
    ${historySection(snapshot, item, run, closeout, transcriptHref)}
    ${filedFromLine(snapshot)}
    ${run?.usagePause ? usagePauseSection(item, run, run.usagePause) : executionControls(item)}
    </div>
    ${issueProperties(snapshot, item, run, time)}
  </article>`;
}

// Why: Only finished work without a pull request can have a change of a folder of this computer.
function localChangeSlot(snapshot: IssueDetailResponse, item: StatusItem): string {
  if (!snapshot.session?.pawsOnly || !snapshot.costItemId || item.state !== "completed" || item.pr)
    return "";
  return `<div id="issue-local-change" data-item="${esc(snapshot.costItemId)}" hidden></div>`;
}

function workFilesSlot(snapshot: IssueDetailResponse): string {
  if (!snapshot.session?.pawsOnly || !snapshot.costItemId) return "";
  return `<div id="issue-work-files" data-item="${esc(snapshot.costItemId)}" hidden></div>`;
}

function closeoutSection(
  snapshot: IssueDetailResponse,
  item: StatusItem,
  verdict: StatusVerdict | undefined,
  run: StatusRun | undefined,
  view: CloseoutView,
  engineUrl: string | null,
  decisionHref: string,
): string {
  const attempt = verdict ? shownAttempt(verdict, view) : undefined;
  const summary =
    verdict && attempt
      ? closeoutSummary(verdict, attemptsOf(verdict), attempt)
      : "Closeout hasn't run yet.";
  const candidateWait = verdict?.checks.find((check) => check.waiting?.kind === "ci")?.waiting;
  const currentWait =
    attempt === verdict?.attempts?.at(-1) &&
    candidateWait?.kind === "ci" &&
    !attempt?.checks.some((check) => check.waiting?.kind === "ci")
      ? candidateWait
      : null;
  const pr = item.pr && safeHref(item.pr.url);
  const ruleCount =
    attempt?.checks.filter(
      (check) => check.kind === "rule" && !["pending", "skipped"].includes(check.state),
    ).length ?? 0;
  const ruleResults = verdict ? renderRuleResults(verdict, view, engineUrl) : "";
  const risk = riskCarryOverSection(snapshot, item) + riskCard(snapshot.risk);
  const disclosures = [
    {
      key: "rules",
      label: `Rules: ${ruleCount ? `${ruleCount} ran` : "none ran"}`,
      content: ruleResults,
      ask: "rule",
    },
    {
      key: "risk",
      label: `Risk: ${snapshot.risk?.tier ?? "not classified"}`,
      content: risk,
      ask: "risk",
    },
  ].map(({ key, label, content, ask }) => {
    const viewKey = `${key}:${item.id}`;
    const open = sectionOpen(
      view,
      viewKey,
      snapshot.questions.some(
        (question) => question.itemId === item.id && question.linkAsk?.kind === ask,
      ),
    );
    return {
      label: content
        ? `<button class="closeout-disclosure" type="button" data-action="section-toggle" data-item="${esc(viewKey)}" data-attempt="1" data-open="${open}" aria-expanded="${open}"${open ? ` aria-controls="closeout-${key}"` : ""}>${esc(label)}</button>`
        : esc(label),
      panel: open && content ? `<div id="closeout-${key}">${content}</div>` : "",
    };
  });
  return `<section id="issue-closeout" class="issue-line-section" aria-label="Closeout"${verdict ? ` data-closeout-item="${esc(verdict.itemId)}"` : ""}>
    <div class="issue-section-heading"><h2>Closeout</h2><span class="issue-meta" data-closeout-summary>${summary}</span>${pr ? `<a class="issue-text-action" href="${esc(pr)}">PR #${item.pr!.number}</a>` : ""}</div>
    ${decisionHref ? `<a class="issue-text-action closeout-decision-link" href="${esc(decisionHref)}">Review decision</a>` : ""}
    ${verdict ? renderCloseoutChecks(verdict, view, engineUrl, Date.parse(snapshot.generatedAt)) : ""}
    ${currentWait ? `<p class="issue-meta">${ciWaitLine(currentWait)}</p>` : ""}
    ${ciFailedWhilePending(snapshot.ciRuns, attempt) ? '<p class="issue-meta">CI already failed on this head, see CI below.</p>' : ""}
    <p class="issue-meta closeout-footer">${disclosures.map(({ label }) => label).join(" · ")}</p>
    ${verdict && run ? evidenceSlot(snapshot, run.id) : ""}
    ${issueMatchSection(verdict?.issueMatch)}
    ${verdict ? reviewFindingsSection(verdict, view) : ""}
    ${disclosures.map(({ panel }) => panel).join("")}
    ${agentChecksSection(snapshot)}
    </section>`;
}

function checkElapsed(startedAt: string, generatedAt: string): string {
  const minutes = Math.floor((Date.parse(generatedAt) - Date.parse(startedAt)) / 60_000);
  return minutes < 1 ? "<1 min" : `${minutes} min`;
}

function agentChecksSection({ agentChecks, generatedAt }: IssueDetailResponse): string {
  if (!agentChecks?.length) return "";
  const rows = agentChecks.map(({ id, state, startedAt, finishedAt, attempt, detail }) => {
    const status =
      state === "running" ? `running for ${esc(checkElapsed(startedAt, generatedAt))}` : state;
    const glyph = state === "passed" ? "completed" : state === "failed" ? "needs_human" : "running";
    return detailLine(`${detailGlyph(glyph)}
      <div class="min-w-0 break-words"><code>${esc(id)}</code> · ${status} · started <time datetime="${esc(startedAt)}">${utcClock(startedAt)} UTC</time>${finishedAt ? ` · finished <time datetime="${esc(finishedAt)}">${utcClock(finishedAt)} UTC</time>` : ""} · attempt ${attempt}
      ${detail ? `<p class="closeout-check-reason whitespace-pre-wrap">${esc(detail)}</p>` : ""}</div>`);
  });
  return `<section aria-labelledby="agent-checks-heading"><h2 id="agent-checks-heading">Checks in the agent's turn</h2>${rows.join("")}</section>`;
}

function riskCarryOverSection(snapshot: IssueDetailResponse, item: StatusItem): string {
  if (!item.riskCarryOver) return "";
  const asking = snapshot.questions.some(
    (question) => question.itemId === item.id && question.linkAsk?.kind === "risk",
  );
  return asking ? "" : riskCarryOverCard(item.riskCarryOver);
}

function waitingCiStatus(): string {
  return `<span class="ds-status issue-ci-status"><span aria-hidden="true">${detailGlyph("verifying")}</span>Waiting for CI</span>`;
}

/* Invariant: The VM view's slots, keeping the notices that apply to an item before its agent starts. */
function issueVmLayout(
  slots: ReturnType<typeof issueVmPageSlots>,
  snapshot: IssueDetailResponse,
  item: StatusItem,
  asks: string,
) {
  return {
    ...slots,
    main: `${asks}${mcpStartRequestSlot(item)}${hostDiskFullNotice(item)}${usageWaitLine(item)}${queueNotice(item)}${slots.main}${localChangeSlot(snapshot, item)}
        ${deadDeliveriesSection(snapshot, item.id)}${untrustedFeedbackSection(snapshot.untrustedFeedback, snapshot.generatedAt)}${sessionSection(snapshot.session)}${workFilesSlot(snapshot)}`,
  };
}

function issueProperties(
  snapshot: IssueDetailResponse,
  item: StatusItem,
  run: StatusRun | undefined,
  time: string | null,
  layoutChecks?: string,
): string {
  const layout = layoutChecks !== undefined;
  const pull = item.pr && safeHref(item.pr.url);
  const external = (url: string, label: string) =>
    `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>`;
  const relations: [string, string][] = [];
  if (snapshot.blocks.length) relations.push(["Blocks", issueLinks(snapshot.blocks, ", ")]);
  if (item.blockers.length) relations.push(["Blocked by", issueLinks(item.blockers, ", ")]);
  const links: [string, string][] = [];
  const source = sourceHref(item);
  if (source && item.source && !layout)
    links.push([esc(item.source.label), external(source, item.id)]);
  if (pull && item.pr && !layout)
    links.push([esc(codeHostLabel() ?? "Code host"), external(pull, `PR #${item.pr.number}`)]);
  const session = sessionLink(item);
  if (session) links.push(["Session", session]);
  return `<aside class="issue-rail bg-[var(--g1)] px-4 py-6 [&_.issue-facts-grid]:block [&_.issue-facts-grid>div]:grid [&_.issue-facts-grid>div]:grid-cols-[88px_minmax(0,1fr)] [&_.issue-facts-grid>div]:pb-2" aria-label="Issue properties"${layout ? ' data-issue-slot="rail"' : ""}>
    ${layoutChecks ?? ""}<h2>Properties</h2>${factList([
      ...(layout
        ? []
        : [
            [
              "Status",
              item.mergePhase === "ci"
                ? waitingCiStatus()
                : detailGlyph(item.state, true) +
                  (item.mergeQueue ? ` · #${item.mergeQueue.position}` : ""),
            ] as const,
          ]),
      ["Project", esc(item.project?.name ?? "No project")],
      ["Repository", `<code>${esc(snapshot.project.repo)}</code>`],
      [
        "Branch",
        item.branch
          ? `<code>${esc(item.branch.replace(/\b[0-9A-HJKMNP-TV-Z]{26}\b/g, "…"))}</code>`
          : "Unassigned",
      ],
      ["Delegated by", esc(item.owner ?? (item.origin ? "Not started yet" : "Unknown"))],
      [
        "Agent",
        esc(pastAgentName(run?.agent ?? item.agent)) +
          (run?.reviewer ? ` · reviewer ${esc(pastAgentName(run.reviewer))}` : ""),
      ],
      ...(run?.route ? [["Route", runRouteValue(run.route)] as const] : []),
      [
        "Runner",
        snapshot.issueVm
          ? issueVmProperty(snapshot.issueVm, snapshot.generatedAt)
          : esc(run?.runner ?? "Not placed yet"),
      ],
      ...(run ? [["Started", esc(ago(run.startedAt, snapshot.generatedAt))] as const] : []),
      ...(time
        ? [["Time budget", `<span class="muted" data-item-now>${esc(time)}</span>`] as const]
        : []),
    ])}
    ${relations.length ? `<h2>Relations</h2>${factList(relations)}` : ""}
    ${timeInState(item.stateTimes)}
    ${layout && !links.length ? "" : `<h2>Links</h2>${factList(links)}`}${linkButtons(item.links.filter((link) => link.href !== item.pr?.url))}
    </aside>`;
}

function elapsedLabel(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

function startedLine(at: string | undefined, verb: "Started" | "Requested", now: string): string {
  if (!at) return "";
  const clockText = utcClock(at);
  if (!clockText) return "";
  if (at.slice(0, 10) === now.slice(0, 10)) return `${verb} at ${clockText} UTC`;
  const day = new Date(at).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
  return `${verb} ${day} at ${clockText} UTC`;
}

function issueRail(
  snapshot: IssueDetailResponse,
  options: {
    run: StatusRun | undefined;
    family: string;
    timestamp: string;
    extras: string;
    limits: string;
    checks: string;
    mode: IssueView;
    costsOpen: boolean;
    closeout: CloseoutView;
  },
): string {
  const { run, family, checks, mode } = options;
  const item = snapshot.issue;
  const times = item.stateTimes;
  const elapsed = times
    ? Date.parse(times.until) - Date.parse(times.since)
    : run
      ? Date.parse(snapshot.generatedAt) - Date.parse(run.startedAt)
      : Number.NaN;
  const properties = issuePropertiesList(
    snapshot,
    run,
    Number.isFinite(elapsed) ? elapsedLabel(elapsed) : "",
    options.timestamp,
  );
  const start = `<aside class="issue-rail" aria-label="Issue properties" data-issue-slot="rail">${family}${properties}${options.extras}${issueUsage(snapshot, options)}`;
  if (mode === "simple") return `${start}</aside>`;
  const runList = !run
    ? ""
    : issueRunList(
        snapshot,
        run,
        run?.route ? runRouteValue(run.route) : "",
        item.source?.label ?? (item.origin ? "MCP" : "Paws"),
      );
  const relations: [string, string][] = [];
  if (snapshot.blocks.length) relations.push(["Blocks", issueLinks(snapshot.blocks, ", ")]);
  if (item.blockers.length) relations.push(["Blocked by", issueLinks(item.blockers, ", ")]);
  const sessionText = sessionLink(item);
  const session = sessionText
    ? `<h2>Links</h2><dl class="issue-run-details"><dt>Session</dt><dd>${sessionText}</dd></dl>`
    : "";
  const other = linkButtons(item.links.filter((link) => link.href !== item.pr?.url));
  const list = (entries: readonly [string, string][]) =>
    `<dl class="issue-run-details">${entries.map(([term, value]) => `<dt>${term}</dt><dd>${value}</dd>`).join("")}</dl>`;
  return `${start}${runList}${deadDeliveriesSection(snapshot, item.id, "rail")}${checks}${relations.length ? `<section><h2>Relations</h2>${list(relations)}</section>` : ""}${session || other ? `<section>${session}${other}</section>` : ""}</aside>`;
}

const EXTERNAL_LINK =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"></path><path d="M10 14 21 3"></path><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h3"></path></svg>';

function sourceHref(item: StatusItem): string | null {
  return item.source?.url ? safeHref(item.source.url) : null;
}

function sessionLink({ session, source }: StatusItem): string {
  if (!session) return "";
  const href = session.url === null ? null : safeHref(session.url);
  const name = source ? `${source.label} session` : "Session";
  const link = href
    ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(name)}</a>`
    : "";
  const shared = session.shared.length ? `shared with ${issueLinks(session.shared, ", ")}` : "";
  return [link, shared].filter(Boolean).join(" ");
}

function visibilityControl({ sessionSearch }: IssueDetailResponse) {
  return sessionSearch
    ? `<button class="issue-link-button" type="button" data-action="session-visibility" data-work="${esc(sessionSearch.itemId)}" data-hidden="${!sessionSearch.hidden}">${sessionSearch.hidden ? "Restore to search" : "Hide from search"}</button>`
    : "";
}

function issueActions(item: StatusItem, extras = ""): string {
  const source = sourceHref(item);
  const pull = item.pr ? safeHref(item.pr.url) : null;
  if (!source && !pull && !extras) return "";
  const open = (href: string, label: string, key: string) =>
    `<a class="btn" data-issue-key="${key}" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(label)} ${EXTERNAL_LINK}</a>`;
  return `<div class="issue-actions">${extras}${source && item.source ? open(source, `Open in ${item.source.label}`, "o") : ""}${pull && item.pr ? open(pull, `Open PR #${item.pr.number}`, "p") : ""}</div>`;
}

function factList(facts: ReadonlyArray<readonly [string, string]>): string {
  return `<dl class="issue-facts-grid">${facts.map(([term, value]) => `<div><dt>${term}</dt><dd>${value}</dd></div>`).join("")}</dl>`;
}

function runDetails(item: StatusItem, run: StatusRun | undefined): string {
  const parts = [itemTimeline(item), run?.setup ? runSetupSection(run.setup) : ""].filter(Boolean);
  return parts.length ? `<div class="run-details">${parts.join("")}</div>` : "";
}

const RESTART_REASON_LABELS: Record<string, string> = {
  findings: "Closeout findings",
  ci: "failing CI",
  review: "review feedback",
  conflict: "a merge conflict",
  follow_up: "a follow-up",
  answer: "an answer",
};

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

function timelineMove(event: string, to: string, extra = ""): string {
  return `<p class="timeline-move font-mono text-xs">${plainWords(event)} <span class="text-muted-foreground"><span aria-hidden="true">→</span><span class="sr-only">to</span> ${esc(itemLabel(to as ItemState) ?? to.replaceAll("_", " "))}</span>${extra}</p>`;
}

function timelineTime(at: string): string {
  return `<time datetime="${esc(at)}" title="${esc(at)}">${esc(clock24(at))}</time>`;
}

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
      ` · ${plainWords(second.event)} <span class="text-muted-foreground"><span aria-hidden="true">→</span><span class="sr-only">to</span> ${esc(itemLabel(second.to as ItemState) ?? second.to.replaceAll("_", " "))}</span> <span class="tag">${group.length / 2} times</span>`,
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

function timelineState(state: string): ItemState {
  return ITEM_STATES.find((value) => value === state) ?? "stopped";
}

const HISTORY_ENDS: Record<string, string> = {
  merged: "Merged",
  completed: "Completed",
  failed: "Stopped",
  cancelled: "Cancelled",
  manual: "Taken over",
};

function historyEvents(item: StatusItem, run: StatusRun | undefined): [string, string][] {
  const timeline = (item.timeline ?? []).filter((entry) => entry.kind !== "ci_rerun");
  const events: [string, string][] = [];
  const start = timeline.find((entry) => entry.event === "dispatched")?.at ?? run?.startedAt;
  if (start) events.push([start, "Started"]);
  let round = 0;
  let opened = false;
  timeline.forEach((entry, at) => {
    const reason = RESTART_REASON_LABELS[entry.reason ?? ""] ?? plainWords(entry.reason ?? "");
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
      events.push([entry.at, `Closeout round ${round}: ${outcome}`]);
    } else if (entry.event === "restart" && entry.from !== "awaiting_input") {
      events.push([entry.at, `Sent back to the agent for ${reason || "a restart"}`]);
    }
    if (entry.kind === "ask") {
      const answer = timeline
        .slice(at + 1)
        .find((next) => next.from === "awaiting_input" && next.kind !== "ask");
      events.push([
        entry.at,
        `Asked: ${plainWords(entry.reason ?? "a question")} · ${answer ? `answered ${clock24(answer.at)}` : "waiting"}`,
      ]);
    }
    if (entry.event === "closeout_accepted" && item.pr && !opened) {
      opened = true;
      events.push([
        run?.activity.find((line) => line.text.includes(item.pr!.url))?.at ?? entry.at,
        `Opened pull request #${item.pr.number}`,
      ]);
    }
    if (HISTORY_ENDS[entry.to]) events.push([entry.at, HISTORY_ENDS[entry.to]!]);
  });
  return events;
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
        .map(([at, label]) =>
          detailLine(
            `${timelineTime(at)}${detailGlyph(timelineState(item.timeline?.find((event) => event.at === at)?.to ?? "running"))}<span>${label}</span><span class="issue-line-end">${esc(ago(at, snapshot.generatedAt))}</span>`,
            ' role="listitem"',
          ),
        )
        .join("")}</div>`
    : "";
  const details = `${
    run
      ? `${stateTimeBar(item.stateTimes)}${activityActions(
          null,
          run.links.filter((link) => !item.links.some((shown) => shown.href === link.href)),
        )}${activityLog(`activity-${run.id}`, run)}`
      : ""
  }${rounds}${extra}`;
  return `<section class="issue-line-section history-section" aria-label="History"><div class="issue-section-heading"><h2 id="activity-heading">History</h2>${transcript}</div>${list}${sectionToggle(key, open, `<b>Every event (${run?.activity.length ?? 0})</b>`, "")}${open ? `<div class="issue-fold-body">${details}</div>` : ""}</section>`;
}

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
        ? "asked what to do"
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

function mcpStartRequestSlot(item: StatusItem): string {
  return item.state === "planning" && item.workItemId
    ? `<div id="mcp-start-request" data-work-item="${esc(item.workItemId)}" hidden></div>`
    : "";
}

function executionControls(item: StatusItem): string {
  return `<div id="execution-controls" data-starting="${item.state === "queued"}" data-item="${esc(item.id)}"${item.workItemId === undefined ? "" : ` data-work-item="${esc(item.workItemId)}"`}${item.version === undefined ? "" : ` data-version="${item.version}"`}${item.noControls ? ' data-no-controls=""' : ""} hidden></div>`;
}

function usagePauseSection(item: StatusItem, run: StatusRun, pause: StatusUsagePause): string {
  const at = utcClock(pause.resumeAt);
  return `<section class="usage-pause" aria-labelledby="usage-pause-heading">
    <div class="between"><h2 id="usage-pause-heading">Paused</h2>${executionControls(item)}</div>
    <div class="closeout-result usage-pause-card"><span class="result-icon" aria-hidden="true">II</span><div class="min-w-0"><p><b>${esc(pastAgentName(pause.agent))} usage limit reached; resumes at ${esc(pause.resumeAt.slice(0, 10))} ${esc(at)} UTC.</b></p><p>The work so far is kept: branch, worktree and the agent conversation. At ${esc(at)} Paws continues the item${run.runner ? ` on runner ${esc(run.runner)}` : ""}.</p></div></div>
  </section>`;
}

function usageWaitLine(item: StatusItem): string {
  const wait = item.usageWait;
  if (!wait) return "";
  const until = wait.until
    ? ` until ${new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(wait.until))} ${utcClock(wait.until)} UTC`
    : "";
  const checked = wait.checkedAt ? ` (checked ${utcClock(wait.checkedAt)})` : "";
  return `<p class="sub" data-usage-wait>${esc(`Waiting for ${pastAgentName(wait.agent)}: usage limit reached${until}${checked}`)}</p>`;
}

function hostDiskFullNotice(item: StatusItem): string {
  if (!item.hostDiskFull) return "";
  return `<section class="closeout-result blocked" aria-labelledby="disk-${esc(item.id)}" data-host-disk-full><span class="result-icon" aria-hidden="true">!</span><div><h3 id="disk-${esc(item.id)}">${esc(item.hostDiskFull)}</h3><p>Paws retries when space is free.</p></div></section>`;
}

function queueNotice(item: StatusItem): string {
  if (item.state !== "queued") return "";
  const held = heldLine(item);
  if (!item.queue)
    return held
      ? `<section class="closeout-result queue-notice" aria-labelledby="queue-${esc(item.id)}"><span class="result-icon" aria-hidden="true">II</span><div><h3 id="queue-${esc(item.id)}">${esc(held)}</h3><p>It holds no runner slot while it waits.</p></div></section>`
      : "";
  const kind = item.queue.waitingFor?.kind ?? "slots";
  const detail =
    kind === "slots"
      ? `<p>${esc(item.queue.ownerCap ? `Waiting: ${capLine(item, item.queue.ownerCap)}. Paws starts ${item.id} when one of them finishes.` : `${held ? `${held}. ` : ""}Paws starts ${item.id} when a slot frees.`)} It holds no runner slot while it waits.</p>`
      : kind === "quota"
        ? `<p><a href="${esc(routeHref({ view: "settings", page: "agent-accounts" }))}">Manage agent accounts</a></p>`
        : "";
  return `<section class="closeout-result queue-notice" aria-labelledby="queue-${esc(item.id)}"><span class="result-icon" aria-hidden="true">${item.queue.position}</span><div><h3 id="queue-${esc(item.id)}">${esc(queueHeading(item.queue))}</h3>${detail}</div></section>`;
}

function activityActions(transcriptHref: string | null, links: StatusLink[]): string {
  const transcript =
    transcriptHref === null
      ? ""
      : `<a class="btn" href="${esc(transcriptHref)}" target="_blank" rel="noopener">Open full agent transcript</a>`;
  const buttons = transcript + linkButtons(links);
  return buttons ? `<div class="row wrap">${buttons}</div>` : "";
}

function entityPicker(
  label: string,
  choices: { value: string; label: string }[],
  selected: string,
): string {
  if (!choices.length) return "";
  return `<label class="entity-picker"><span>${label}</span><select data-route-picker aria-label="${label}">${selected ? "" : '<option value="">Choose a result</option>'}${choices.map((choice) => `<option value="${esc(choice.value)}"${choice.value === selected ? " selected" : ""}>${esc(choice.label)}</option>`).join("")}</select></label>`;
}
