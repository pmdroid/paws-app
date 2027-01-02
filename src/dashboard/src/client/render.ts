import { ChevronDown } from "lucide-react";
import { issueIcon } from "./issue-icons";
import { runMilestones } from "./run-summary";
import { issueTimestamp, originalRequest } from "./issue-details";
import { issueProgress, hasConversation, progressHeader } from "./issue-tracker";
import { runTranscript } from "./run-transcript";
import { RULECHECK_RESULT_ID, RULECHECK_RESULT_LABEL } from "../rulecheck-report";
import { issueLane, issueSearchText, NO_PROJECT_FILTER } from "./issue-filter";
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
  Means,
  StatusItem,
  StatusItemEvent,
  StatusLink,
  StatusRun,
  StatusUsagePause,
  StatusVerdict,
} from "../contract";
import { ago, clock, clock24, esc, linkButtons, safeHref, utcClock } from "./format";
import { routeHref, type Route } from "./route";
import { plainTask } from "./format";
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
  transcriptHref,
  type CloseoutView,
} from "./closeout";
import { renderRuleResults } from "./rules";
import { pastAgentName } from "./agents";
import { ciWaitLine } from "./closeout-activity";
import { issueChecks } from "./issue-view-checks";
import { closeoutSummary, isCloseoutQuestion } from "./closeout-section";
import { filedFromLine } from "./follow-ups";
import { resultsSection } from "./results";
import { failedCiPanel, waitingCiPanel } from "./github-ci";
import { ciRunsSection, ciFailedWhilePending } from "./issue-ci";
import { reviewFindingsSection } from "./review-findings";
import { evidenceSlot, renderEvidenceGallery, renderEvidencePage, runEvidence } from "./evidence";
import { PAGES } from "./navigation";
import { renderMergeQueue } from "./merge-queue";
import { compactIssueAge, itemAgeLine, stateTimeBar, stateTitle } from "./state-times";
import { issueTimeLine } from "./doing";
import { LANES, MEANING, statusText, statusTime, statusTimeHtml, type Lane } from "./meaning";
import {
  activeMergeRepair,
  issueLayout,
  agentChecksDisclosure,
  type IssueView,
} from "./issue-layout";
import { issuePropertiesList, issueRunList, issueUsage } from "./issue-sidebar";
import { steerFor, steerForm, transcriptPreview } from "./issue-transcript";
import { earlierUpdates, transcriptFilters } from "./transcript-filter";
import { currentHead, inMergeQueue, keptDecisions, mergedSection } from "./issue-progress";
import { issueTimeCost, timeCostToggleKey } from "./issue-time-cost";
import { deadDeliveriesSection } from "./dead-deliveries";
import { visualReviewSection } from "./visual-review";
import { flowLine } from "./issue-flow";
import { originLine, originMark } from "./work-origin";
import { NEW_WORK_PANEL, ISSUE_START_PANEL, workPanelButton } from "./work-panel";
import { renderApprovals } from "./approvals";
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
  splitFamily,
  splitRail,
  subIssueBackLink,
  subIssueSections,
} from "./issue-split-progress";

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
          : PAGE_ROOTS[model.route.view]
            ? PAGE_ROOTS[model.route.view]!
            : settingsPage
              ? renderSettingsPage(
                  settingsPage,
                  route.view === "workspace" ? route.plugin : undefined,
                )
              : model.route.view === "evidence"
                ? renderEvidence(model)
                : model.route.view === "approvals"
                  ? renderApprovals(model)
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
                            model.issueRailDefault,
                            false,
                            model.issueTab,
                            model.issueToolbar,
                          )
                        : model.phase !== "loading" && model.issues && route.view === "issues"
                          ? viewIssues(model.issues, route.id, model.backlog, model.showCancelled)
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
  backlog = "",
  cancelled = false,
): string {
  const selected = id ? list.issues.find((item) => item.id === id) : undefined;
  if (id && !selected)
    return `${pageHeading("issues")}<div class="empty">Issue not found. Choose an issue from the list.</div>${entityPicker(
      list.issues.map((item) => ({
        value: routeHref({ view: "issues", id: item.id }),
        label: `${item.id} · ${item.title}`,
      })),
    )}`;
  if (selected) return issuePending();

  const issues = list.issues.filter((item) => cancelled || issueLane(item) !== "cancelled");
  const archived = (item: IssueListItem) => item.archivedAt !== undefined;
  const shownTabs = ISSUE_TABS.filter(([state]) => cancelled || state !== "cancelled");
  const tabs = shownTabs
    .map(([state, label]) =>
      filterTab({
        label,
        count: issues.filter((item) =>
          state === "archived"
            ? archived(item)
            : !archived(item) && (state === "all" || issueLane(item) === state),
        ).length,
        active: state === "all",
        ...{ "data-action": "issue-filter", "data-issue-filter": state },
      }),
    )
    .join("");
  const projects = new Map<string, string>();
  const agents = new Map<string, string>();
  for (const item of issues) {
    if (item.project) projects.set(item.project.id, item.project.name);
    if (item.agent) agents.set(item.agent, pastAgentName(item.agent));
  }
  if (projects.size && (backlog || issues.some((item) => !item.project)))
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
  const groups = LANES.map(([key, name]) => {
    const items = issues.filter((item) => issueLane(item) === key);
    const saved = key === "backlog" ? backlog : "";
    if (!items.length && !saved) return "";
    const current = items.filter((item) => !archived(item));
    const more =
      key === "done"
        ? gridRow(
            { className: "issue-columns", hidden: true },
            '<button class="issue-more" type="button" data-action="issue-more" aria-expanded="false"></button>',
          )
        : "";
    return `<section role="rowgroup" data-issue-group="${key}"${current.length || saved ? "" : " hidden"}>
      ${groupHeader({ state: LANE_GLYPH[key], name, count: current.length })}
      ${saved}${items.map((item) => issueRow(list.generatedAt, item)).join("")}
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
    <div class="issue-table"><div class="issue-grid" role="table" aria-label="Issues">${gridRow({ className: "issue-columns", columnHead: true, role: "row" }, columns)}${groups}</div>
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

const ISSUE_TABS = [["all", "All"], ...LANES, ["archived", "Archived"]] as const;
const LANE_GLYPH: Record<Lane, Means> = {
  ...({ needs: "person", active: "working", waiting: "waiting" } as const),
  ...({ paused: "paused", backlog: "not_started", done: "done" } as const),
  cancelled: "cancelled",
};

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

export const issueHeader = progressHeader;

function issueRow(generatedAt: string, item: IssueListItem): string {
  const { status } = item;
  const lane = issueLane(item);
  const age = compactIssueAge(item, Date.parse(generatedAt));
  const href = routeHref({ view: "issues", id: item.id });
  const text = statusText(status);
  const time = lane === "done" || lane === "cancelled" ? "" : statusTimeHtml(status, generatedAt);
  const full = [text, statusTime(status, generatedAt)].filter(Boolean).join(" · ");
  const detail = time
    ? `<span class="phase-text">${esc(text)}</span><span class="phase-time">${time}</span>`
    : esc(text);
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
        "data-issue-state": lane,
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
    <span role="cell">${statusGlyph({ state: status.means, glyphOnly: true })}</span>
    <span role="cell" class="issue-id"><a href="${href}" data-issue-link data-issue-open>${esc(item.id)}</a></span>
    <span role="cell" class="issue-title" title="${esc(item.title)}"><a href="${href}" tabindex="-1" data-issue-link>${esc(item.title)}</a>${originMark(item)}</span>
    <span role="cell" class="issue-meta" title="${esc(item.project?.name ?? "")}">${esc(item.project?.name ?? "—")}</span>
    <span role="cell" class="issue-meta">${esc(item.agent ? pastAgentName(item.agent) : "—")}</span>
    <span role="cell" class="issue-detail${time ? " phase-cell" : ""}${lane === "needs" ? " issue-wait" : ""}" title="${esc(full)}" data-wait-reason>${detail}</span>
    <span role="cell" class="issue-action">${pick}${archiveAction}</span>
    <span role="cell" class="issue-age" title="${esc(itemAgeLine(item) ?? age)}">${age}</span>`,
  );
}

function issueLinks(ids: readonly string[]): string {
  return ids
    .map((id) => `<a href="${routeHref({ view: "issues", id })}">${esc(id)}</a>`)
    .join(", ");
}

export function inboxConversation(snapshot: IssueDetailResponse, view: CloseoutView) {
  return issuePage(snapshot, view, null, "simple", true, true);
}

const VISUAL_REVIEW = "Screenshots of the changed screens are waiting for a person to accept them.";

function issuePage(
  snapshot: IssueDetailResponse,
  closeout: CloseoutView,
  engineUrl: string | null,
  mode?: RenderModel["issueViewMode"],
  railDefault = true,
  reader = false,
  tab: RenderModel["issueTab"] = "issue",
  issueToolbar?: RenderModel["issueToolbar"],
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
  const { status } = item;
  const splitParked =
    snapshot.split !== undefined &&
    splitFamily(snapshot.split) &&
    (item.state === "completed" || item.state === "merged");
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
  const transcriptUrl =
    run === undefined || snapshot.source !== "live" ? null : transcriptHref(run.id, engineUrl);
  const ciWait =
    item.mergePhase === "ci"
      ? snapshot.mergeQueue.find((entry) => entry.itemId === item.id)?.ciWait
      : undefined;
  /* Invariant: What the agent fixes now. Null for a person who may not see the run. */
  const fixes = activeMergeRepair(snapshot);
  const ciRound =
    fixes === "ci"
      ? snapshot.ciRounds.findLast(
          (round) =>
            round.itemId === item.id &&
            (run === undefined || round.runId === null || inRun(run, round.runId)),
        )
      : undefined;
  const failedCi =
    ciRound?.next === "agent" ? ciRound.checks.filter((check) => check.state === "failed") : [];
  const time = issueTimeLine(item);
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
        ? `<aside class="issue-blocking">${detailGlyph("needs_human")}<div><strong>Waiting for your input</strong><p>${esc(plainTask(openQuestion?.title ?? VISUAL_REVIEW))}</p><a href="${action}">Review request</a></div></aside>`
        : "";
  if (mode) {
    const detailed = mode === "detailed";
    const needsPerson = asked.length > 0 || waitingReview;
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
    const evidence = recorded ? runEvidence(snapshot, recorded.id) : [];
    const outcome = mergedSection(
      item,
      verdict,
      snapshot.mergeHistory.findLast(
        (entry) => entry.itemId === item.id && entry.outcome === "merged",
      ),
    );
    const queued = inMergeQueue(item, verdict);
    const tabbed = !splitParked && !reader;
    const checks = issueChecks({
      snapshot,
      item,
      verdict,
      view: closeout,
      engineUrl,
      detailed: detailed || tab === "checks",
      context: {
        head: currentHead(item, verdict),
        evidence,
        decisionHref,
        decisions: keptDecisions(item, verdict ? attemptsOf(verdict).at(-1) : undefined),
      },
      open: (key, fallback) => sectionOpen(closeout, key, fallback),
    });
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
            paused: item.doing?.kind === "paused" || run?.state === "paused",
            failed: item.state === "needs_human" || verdict?.decision === "rejected",
            item: item.state,
            run: run?.state,
            messageItemId: snapshot.session?.messageItemId,
            conflict: fixes === "conflict",
          });
    const setup = issueVmSetupSection(vmSetup);
    const agentChecks = agentChecksDisclosure({
      checks: checks.agent,
      counts: checks.remaining,
      key: `setup:${item.id}`,
      expanded: sectionOpen(
        closeout,
        `setup:${item.id}`,
        !checks.main || checks.remaining.some((check) => check.state !== "passed"),
      ),
    });
    const showProgress = !splitParked;
    const request =
      !reader && (splitParked || tab === "issue") ? originalRequest(snapshot.request) : "";
    const stagesKey = `issue-stages:${item.id}`;
    const pending = tabbed && !vmPage ? asks : "";
    const showTranscript = reader || (tabbed && tab === "transcript");
    const jump =
      (openQuestion || waitingReview) &&
      action !== "#issue-questions" &&
      !(pending && openQuestion?.linkAsk?.kind === "rounds")
        ? { target: action.slice(1), label: "Review" }
        : undefined;
    const runEntries =
      run && showTranscript
        ? runTranscript(run.id, run.state === "done" || run.state === "stopped")
        : [];
    const transcript =
      !showTranscript || (reader && !asks && !hasConversation(snapshot, run, runEntries))
        ? ""
        : transcriptPreview({
            run,
            transcript: runEntries,
            filters: transcriptFilters(),
            questions: asks,
            questionsOnIssue: tabbed,
            working: false,
            setup: "",
            setupAt: snapshot.agentChecks?.reduce(
              (lastCheckAt, check) =>
                Math.max(lastCheckAt, Date.parse(check.finishedAt ?? check.startedAt)),
              0,
            ),
            checks: "",
            session: snapshot.session,
            disconnected: status.means === "unknown",
            transcriptHref: null,
            open: (key, fallback) => sectionOpen(closeout, key, fallback),
            plain: plainTask,
            ...(tabbed ? { earlier: earlierUpdates(run?.id ?? item.id) } : {}),
          });
    const panel = splitParked
      ? ""
      : needsPerson
        ? asks && !waitingReview
          ? ""
          : blocking
        : settled
          ? ""
          : ciWait
            ? waitingCiPanel(ciWait, snapshot.generatedAt)
            : failedCi.length && ciRound
              ? failedCiPanel(ciRound, failedCi, snapshot.generatedAt)
              : status.means === "unknown"
                ? `<p class="issue-next"><a class="issue-text-action" href="${esc(routeHref({ view: "runners", id: null }))}">Check runners</a></p>`
                : "";
    const next = `${!settled && run?.usagePause ? usagePauseSection(item, run, run.usagePause) : ""}${panel}`;
    const summary = originLine(item, snapshot.generatedAt) + flowLine(item);
    const session =
      !run && !steer ? "" : sessionSection(snapshot.session, { form: !steer, history: false });
    const conversation =
      !showTranscript || (!transcript && !steer)
        ? ""
        : `<div class="issue-conversation">${transcript}${steerForm(steer)}</div>`;
    if (reader) return conversation;
    const files = workFilesSlot(snapshot);
    const gallery = recorded ? evidenceSlot(snapshot, recorded.id) : "";
    const artifacts = `<div class="issue-artifacts">${files}${gallery}${gallery || files ? "" : '<p class="issue-meta">No artifacts yet.</p>'}</div>`;
    const passedSetup = checks.remaining.every((check) => check.state === "passed");
    const checkPanel =
      agentChecks || checks.main
        ? `<div class="work-evidence">${passedSetup ? checks.main + agentChecks : agentChecks + checks.main}</div>`
        : '<p class="issue-meta">No checks have run yet.</p>';
    const selected = tabbed ? tab : undefined;
    const panels = {
      issue: "",
      transcript: conversation,
      checks: checkPanel,
      artifacts,
      history: "",
    };
    // Why: Completed split parents have no tabs and still need access to the run.
    let runSummary = "";
    if (selected === "history" || splitParked) {
      const costsOpen = sectionOpen(closeout, timeCostToggleKey(item.id, mode), false);
      const breakdown = issueTimeCost(snapshot.timeCost, {
        view: mode,
        itemId: item.id,
        open: costsOpen,
        setup: { view: vmSetup, phase: snapshot.issueVm?.phase ?? null },
      });
      const usage = issueUsage(snapshot, {
        mode,
        costsOpen,
        closeout,
        limits: issueLimits(asked),
        breakdown,
      });
      const runList =
        run && (detailed || !splitParked)
          ? issueRunList(
              snapshot,
              run,
              run.route ? runRouteValue(run.route) : "",
              item.source?.label ?? (item.origin ? "MCP" : "Paws"),
            )
          : "";
      const fallback = breakdown ? "" : '<div id="issue-costs" hidden></div>';
      runSummary = `<div class="issue-run-summary">${usage}${fallback}${runList}</div>`;
    }
    if (selected === "history") {
      const events = historySection(snapshot, item, run, closeout);
      const diagnostics = detailed
        ? riskCard(snapshot.risk, true) + (verdict ? reviewFindingsSection(verdict, closeout) : "")
        : "";
      panels.history = `<div id="issue-history">${runSummary}${events || '<p class="issue-meta">No run history yet.</p>'}${diagnostics}${steer ? session : ""}</div>`;
    }
    const secondary = selected ? panels[selected] : "";
    const filesInConflict = fixes === "conflict" ? item.held?.files : undefined;
    const conflict = filesInConflict?.length
      ? `<section class="issue-outcome" id="issue-outcome" data-outcome="conflict"><h2>Conflicting files</h2>${filesInConflict.map((file) => `<div class="issue-outcome-row">${detailGlyph("needs_human")}<code>${esc(file)}</code><small>Changed on both branches</small></div>`).join("")}</section>`
      : "";

    return `${pageHeading("issues")}${issueLayout({
      tab: selected,
      preview: previewLink,
      view: mode,
      id: item.id,
      title: item.title,
      status,
      details: {
        mobile: !railDefault,
        toolbar: issueToolbar,
        rail: railDefault,
      },
      back: subIssueBackLink(snapshot),
      stages:
        splitParked && snapshot.split
          ? `<strong class="issue-family-status">${esc(statusText(status))}</strong>${splitBranch(snapshot.split)}`
          : "",
      next: secondary
        ? ""
        : showProgress
          ? issueProgress(snapshot, {
              question: pending && action === "#issue-questions" ? openQuestion : undefined,
              jump,
              stagesKey,
              stagesOpen: sectionOpen(closeout, stagesKey, false),
            }) +
            (outcome || queued ? "" : next) +
            setup +
            (pending ? `<div class="issue-pending">${pending}</div>` : "") +
            conflict +
            (request ? `<div class="work-evidence">${request}</div>` : "")
          : request + (outcome ? "" : next),
      controls: settled || run?.usagePause ? "" : executionControls(item),
      main: secondary
        ? secondary
        : splitParked
          ? asks
          : `${subIssueSections(snapshot)}${mcpStartRequestSlot(item)}${outcome}${hostDiskFullNotice(item)}
        ${untrustedFeedbackSection(snapshot.untrustedFeedback, snapshot.generatedAt)}
        <div id="issue-visual-review">${visualReviewSection(snapshot, item, engineUrl, run?.itemId)}</div>
        ${!titleLink || item.state === "merged" || item.state === "completed" || (snapshot.followUps?.length ?? 0) ? resultsSection(snapshot, item, { pull: !outcome && !queued }) : ""}
        ${localChangeSlot(snapshot, item)}${steer ? "" : session}${renderIssueRelations(item.id, item.relations)}`,
      rail: issueRail(snapshot, {
        run,
        timestamp: issueTimestamp(
          startedLine(
            run?.startedAt ?? delegated,
            run ? "Started" : "Requested",
            snapshot.generatedAt,
          ),
        ),
        extras:
          '<div data-issue-slot="summary">' +
          summary +
          "</div>" +
          issueActions(item, visibilityControl(snapshot)) +
          (splitParked ? runSummary : ""),
        family: splitRail(snapshot),
        checks: checks.rail,
        mode,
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
      <div class="issue-id-row"><span class="lin-id">${esc(item.id)}</span>${detailGlyph(status.means, MEANING[status.means].label)}${delegated ? `<span>${esc(ago(delegated, snapshot.generatedAt).replace(/ ago$/, ""))} since delegated</span>` : ""}${issueActions(item, visibilityControl(snapshot))}</div>
      <h1 class="issue-title">${esc(item.title)}</h1>${originLine(item, snapshot.generatedAt)}${flowLine(item)}
      ${previewLink}
      <p id="issue-costs" class="mt-2 text-xs tabular-nums text-muted-foreground" hidden></p>
    </header>
    ${issueProgress(snapshot)}
    ${ciWait ? waitingCiPanel(ciWait, snapshot.generatedAt) : ciRound && failedCi.length ? failedCiPanel(ciRound, failedCi, snapshot.generatedAt) : ""}
    ${blocking}
    ${mcpStartRequestSlot(item)}
    ${closeoutBlocked && !decisionCard ? verification : ""}
    ${hostDiskFullNotice(item)}
    ${issueVmSetupSection(vmSetup)}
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
    ${historySection(snapshot, item, run, closeout, { transcriptLink: transcriptUrl })}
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
  if (!snapshot.costItemId) return "";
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

/* Invariant: The VM view's slots, keeping the notices that apply to an item before its agent starts. */
function issueVmLayout(
  slots: ReturnType<typeof issueVmPageSlots>,
  snapshot: IssueDetailResponse,
  item: StatusItem,
  asks: string,
) {
  return {
    ...{ ...slots, status: item.status },
    main: `${asks}${mcpStartRequestSlot(item)}${hostDiskFullNotice(item)}${slots.main}${localChangeSlot(snapshot, item)}
        ${deadDeliveriesSection(snapshot, item.id)}${untrustedFeedbackSection(snapshot.untrustedFeedback, snapshot.generatedAt)}${sessionSection(snapshot.session)}${workFilesSlot(snapshot)}`,
  };
}

function issueProperties(
  snapshot: IssueDetailResponse,
  item: StatusItem,
  run: StatusRun | undefined,
  time: string | null,
): string {
  const { status } = item;
  const pull = item.pr && safeHref(item.pr.url);
  const external = (url: string, label: string) =>
    `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>`;
  const relations: [string, string][] = [];
  if (snapshot.blocks.length) relations.push(["Blocks", issueLinks(snapshot.blocks)]);
  if (item.blockers.length) relations.push(["Blocked by", issueLinks(item.blockers)]);
  const links: [string, string][] = [];
  const source = sourceHref(item);
  if (source && item.source) links.push([esc(item.source.label), external(source, item.id)]);
  if (pull && item.pr)
    links.push([esc(codeHostLabel() ?? "Code host"), external(pull, `PR #${item.pr.number}`)]);
  const session = sessionLink(item);
  if (session) links.push(["Session", session]);
  return `<aside class="issue-rail bg-[var(--g1)] px-4 py-6 [&_.issue-facts-grid]:block [&_.issue-facts-grid>div]:grid [&_.issue-facts-grid>div]:grid-cols-[88px_minmax(0,1fr)] [&_.issue-facts-grid>div]:pb-2" aria-label="Issue properties">
    <h2>Properties</h2>${factList([
      [
        "Status",
        `${detailGlyph(status.means, MEANING[status.means].label)} · ${esc(statusText(status))}`,
      ],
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
    <h2>Links</h2>${factList(links)}${linkButtons(item.links.filter((link) => link.href !== item.pr?.url))}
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
    checks: string;
    mode: IssueView;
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
  const start = `<aside class="issue-rail" aria-label="Issue properties" data-issue-slot="rail">${family}${properties}${options.extras}`;
  if (mode === "simple") return `${start}</aside>`;
  const relations: [string, string][] = [];
  if (snapshot.blocks.length) relations.push(["Blocks", issueLinks(snapshot.blocks)]);
  if (item.blockers.length) relations.push(["Blocked by", issueLinks(item.blockers)]);
  const sessionText = sessionLink(item);
  const session = sessionText
    ? `<h2>Links</h2><dl class="issue-run-details"><dt>Session</dt><dd>${sessionText}</dd></dl>`
    : "";
  const other = linkButtons(item.links.filter((link) => link.href !== item.pr?.url));
  const list = (entries: readonly [string, string][]) =>
    `<dl class="issue-run-details">${entries.map(([term, value]) => `<dt>${term}</dt><dd>${value}</dd>`).join("")}</dl>`;
  return `${start}${deadDeliveriesSection(snapshot, item.id, "rail")}${checks}${relations.length ? `<section><h2>Relations</h2>${list(relations)}</section>` : ""}${session || other ? `<section>${session}${other}</section>` : ""}</aside>`;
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
  const shared = session.shared.length ? `shared with ${issueLinks(session.shared)}` : "";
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

function runDetails(item: StatusItem): string {
  const timeline = itemTimeline(item);
  return timeline ? `<div class="run-details">${timeline}</div>` : "";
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
      .reverse()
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
  return `<p class="timeline-move font-mono text-xs">${plainWords(event)} <span class="text-muted-foreground"><span aria-hidden="true">→</span><span class="sr-only">to</span> ${esc(stateTitle(to))}</span>${extra}</p>`;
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
      ` · ${plainWords(second.event)} <span class="text-muted-foreground"><span aria-hidden="true">→</span><span class="sr-only">to</span> ${esc(stateTitle(second.to))}</span> <span class="tag">${group.length / 2} times</span>`,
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

const HISTORY_ENDS = new Set(["merged", "completed", "failed", "cancelled", "manual"]);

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
    if (HISTORY_ENDS.has(entry.to)) events.push([entry.at, stateTitle(entry.to)]);
  });
  // Why: Derive rounds and answers chronologically. A pull request can have its own timestamp.
  return events.sort(([a], [b]) => Date.parse(a) - Date.parse(b)).reverse();
}

function historySection(
  snapshot: IssueDetailResponse,
  item: StatusItem,
  run: StatusRun | undefined,
  view: CloseoutView,
  heading?: { transcriptLink: string | null },
): string {
  const rounds = fixRounds(snapshot, item, run);
  const extra = runDetails(item);
  if (!run && !rounds && !extra) return "";
  if (!heading) {
    const milestones = runMilestones(snapshot, run);
    const more =
      (run
        ? stateTimeBar(item.stateTimes) +
          activityActions(
            run.links.filter((link) => !item.links.some((shown) => shown.href === link.href)),
          )
        : "") +
      rounds +
      extra;
    return (
      '<section class="issue-line-section history-section" aria-label="History">' +
      milestones +
      (more
        ? `<details id="history-transitions" class="work-disclosure"><summary>State changes and timing${issueIcon(ChevronDown)}</summary>` +
          more +
          "</details>"
        : "") +
      "</section>"
    );
  }
  const events = historyEvents(item, run);
  const key = `history:${item.id}`;
  const open = sectionOpen(view, key, false);
  const transcriptLink = heading?.transcriptLink;
  const transcript = !transcriptLink
    ? ""
    : `<a class="history-transcript text-sm" href="${esc(transcriptLink)}" target="_blank" rel="noopener" aria-label="Open full agent transcript">Transcript</a>`;
  const title = heading
    ? `<div class="issue-section-heading"><h2 id="activity-heading">History</h2>${transcript}</div>`
    : "";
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
          run.links.filter((link) => !item.links.some((shown) => shown.href === link.href)),
        )}${activityLog(`activity-${run.id}`, run)}`
      : ""
  }${rounds}${extra}`;
  return `<section class="issue-line-section history-section" aria-label="History">${title}${list}${sectionToggle(key, open, `<b>Every event (${run?.activity.length ?? 0})</b>`, "")}${open ? `<div class="issue-fold-body">${details}</div>` : ""}</section>`;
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
    .sort((a, b) => Date.parse(b.recordedAt) - Date.parse(a.recordedAt) || b.round - a.round)
    .map((round) => {
      const failed = round.checks.filter((check) => check.state === "failed");
      return `<li><div><b>CI round ${round.round}</b> on <span class="mono">${esc(round.head.slice(0, 7))}</span> · ${esc(next(round))} · <span class="muted">${esc(clock24(round.recordedAt))}</span></div>${failed.length ? `<div class="row wrap">${failed.map((check) => (check.url ? `<a href="${esc(check.url)}" target="_blank" rel="noopener noreferrer">${esc(check.name)}</a>` : `<span>${esc(check.name)}</span>`) + (check.logPath ? ` <a href="${esc(check.logPath)}" target="_blank" rel="noopener noreferrer">Stored log</a>` : "")).join("")}</div>` : ""}</li>`;
    })
    .join("")}</ol></section>`;
}

function activityLog(key: string, run: StatusRun): string {
  const lines = run.activity.toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at)).reverse();
  return `<div class="log" data-log="${esc(key)}" data-newest-first>${lines.map((line) => `<div class="ln ${esc(line.kind)}"><span class="ts">${esc(clock(line.at))}</span><span class="ty">${esc(line.kind)}</span><span class="tx">${esc(plainTask(line.text))}</span></div>`).join("")}</div>`;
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
    <div class="between"><h2 id="usage-pause-heading">Usage limit</h2>${executionControls(item)}</div>
    <div class="closeout-result usage-pause-card"><span class="result-icon" aria-hidden="true">II</span><div class="min-w-0"><p><b>${esc(pastAgentName(pause.agent))} usage limit reached; resumes at ${esc(pause.resumeAt.slice(0, 10))} ${esc(at)} UTC.</b></p><p>The work so far is kept: branch, worktree and the agent conversation. At ${esc(at)} Paws continues the item${run.runner ? ` on runner ${esc(run.runner)}` : ""}.</p></div></div>
  </section>`;
}

function hostDiskFullNotice(item: StatusItem): string {
  if (!item.hostDiskFull) return "";
  return `<section class="closeout-result blocked" aria-labelledby="disk-${esc(item.id)}" data-host-disk-full><span class="result-icon" aria-hidden="true">!</span><div><h3 id="disk-${esc(item.id)}">${esc(item.hostDiskFull)}</h3><p>Paws retries when space is free.</p></div></section>`;
}

function activityActions(links: StatusLink[]): string {
  const buttons = linkButtons(links);
  return buttons ? `<div class="row wrap">${buttons}</div>` : "";
}

function entityPicker(choices: { value: string; label: string }[]): string {
  if (!choices.length) return "";
  return `<label class="entity-picker"><span>Issue</span><select data-route-picker aria-label="Issue"><option value="">Choose a result</option>${choices.map((choice) => `<option value="${esc(choice.value)}">${esc(choice.label)}</option>`).join("")}</select></label>`;
}
