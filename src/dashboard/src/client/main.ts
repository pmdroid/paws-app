import { createCheckReaders } from "./check-reader";
import { showsBacklog, showsBoard } from "./board-view";
import { viewBoard } from "./issues-board";
import { createElement, type ReactElement } from "react";
import { typing } from "./shortcuts";
import { journalCaught } from "../journal";
import { renderMarkup, themedMarkup } from "./theme";
import { installSettingsHelp } from "./settings-help-events";
import { mountShell } from "./shell";

import {
  SESSION_VISIBILITY_PATH,
  ACCEPTANCE_PATH,
  FINDING_ISSUE_PATH,
  FOLLOW_UP_DISMISS_PATH,
  FOLLOW_UP_START_PATH,
  WORK_ARCHIVE_PATH,
  issueCheckLogPath,
  parseIssueCheckLogResponse,
  questionPath,
  type IssueCheckLogResponse,
  type StatusItem,
} from "../contract";
import {
  attemptsOf,
  checkAnchor,
  checkHash,
  checkKey,
  checkLogRevision,
  emptyCloseoutView,
  isOpen,
  parseCheckHash,
  type CheckLogView,
} from "./closeout";
import { tickCloseoutTimes } from "./closeout-activity";
import { reviewDecisionClick, holdReviewDecision } from "./review-decision-view";
import { captureChat, restoreChat, registerChatFilters, scrollToIssueSection } from "./chat-view";
import { toggleTranscriptFilter } from "./transcript-filter";
import { issueTab, phaseTab } from "./issue-layout";
import { captureLogs, followLog, restoreLogs } from "./log-scroll";
import { earlierRoundsKey, findingIssueKey } from "./review-findings";
import { createIssueCosts } from "./issue-costs";
import { createLocalChange } from "./local-change";
import { createWorkFiles } from "./work-files";
import { createIssueRelations } from "./issue-relations-submit";
import { readCsrfToken } from "./csrf";
import { loadAgents } from "./agents";
import { createBulkArchive } from "./bulk-archive";
import {
  issueFilterFromSearch,
  issueFilterSearch,
  issueRowMatches,
  type IssueListFilter,
} from "./issue-filter";
import { openDetail, renderBanner, renderPending, type RenderModel } from "./render-model";
import { Inbox } from "./inbox";
import { listBacklog } from "./backlog";
import { focusFilterOnSlash, selectedOverviewRow } from "./shortcuts";
import type { LaneFilter } from "./merge-queue";
import { mergeQueueShortcut, mergeRows, toggleMergeRow } from "./merge-queue-rows";
import { routePath, matchRoute, parseRoute, routerBase, routeResource, type Route } from "./route";
import { livePoll, PAGE_POLL_MS } from "./poll";
import { syncRunTranscript } from "./run-transcript";
import { createPageLoader, errorText } from "./page-loader";
import {
  settingsAreEditable,
  settingsQuery,
  settingsRedirect,
  setInstalledAgents,
  shownSettingsPage,
} from "./settings-pages";
import { scrollToSettingsMatch } from "./settings-search";

import { createIssueStart } from "./issue-start";
import { hasProjects, localWorkspace, standaloneWorkspace } from "./workspace-identity";
import { createNewWork } from "./new-work";
import { pluginPageTitle, subscribePluginPages } from "./plugin-page-links";
import { NEW_WORK_PANEL } from "./work-panel";
import { createApprovalCount, createNeedsInput, createWorkflowCount } from "./needs-input";
import { createRunnerPresence } from "./runner-presence";
import { createExecutionControls, sendExecutionControl } from "./execution-controls";
import { createMcpStartRequest } from "./mcp-start-request";
import { linkAskAnchor } from "./link-ask";
import {
  discardLinkAskClick,
  dismissClosedQuestionClick,
  rememberLinkAskDraft,
  stopFromLinkAsk,
  submitLinkAsk,
} from "./link-ask-submit";
import {
  discardQuestionAnswerClick,
  rememberQuestionAnswerDraft,
  submitQuestionAnswer,
} from "./question-answer-submit";
import {
  discardSessionMessageClick,
  rememberSessionMessageDraft,
  steerShortcut,
  submitSessionMessage,
} from "./session-message-submit";
import { openSplitFeedback, selectSplitDraft } from "./issue-split";
import { syncSplitFeedback } from "./issue-split-feedback";
import { clickVisualReviewAsk, submitVisualReviewAsk } from "./visual-review-ask";
import { createDeadDeliveryRetry } from "./dead-delivery-retry";
import type { RunEvidenceSource } from "./evidence";
import {
  initializeWorkspaceAccess,
  showWorkspaceSettingsPage,
  takeSignInReturn,
  workspaceName,
  workspaceReader,
} from "./workspace";
import { itemLinkTarget, questionTarget } from "./question-link";

const RUNNER_PRESENCE_POLL_MS = 60_000;

installSettingsHelp();
const shell = mountShell(
  (key) =>
    issueShortcut(key) ||
    mergeQueueShortcut(key, paint, () => void reload()) ||
    (runnerPage.value?.shortcut(key) ?? false),
);
const router = shell.router;

const mountCheckReaders = createCheckReaders();
const issueCosts = createIssueCosts();
const localChange = createLocalChange();
const workFiles = createWorkFiles();
const issueRelations = createIssueRelations(reload);
const costsPage = lazyPage(async () => (await import("./costs-page")).CostsPage);
const onboardingPage = lazyPage(async () => (await import("./setup-checks")).Onboarding);
const projectsPage = lazyPage(async () => import("./projects-page"));
const pluginPage = lazyPage(async () => (await import("./plugin-data-page")).PluginDataPage);
const workflowPages = lazyPage(() => import("./workflows-page"));
const repositoriesPage = lazyPage(
  async () => (await import("./repositories-page")).RepositoriesPage,
);
const issueStart = createIssueStart(reload);
const mobileIssue = matchMedia("(max-width: 700px)");
const wideIssue = matchMedia("(min-width: 1051px)");
function railDefault() {
  return wideIssue.matches;
}

function refreshOverview() {
  if (workspaceReady && currentRoute().view === "overview" && page.overview) paint();
}
const newWork = createNewWork(
  async (key) => {
    await router.navigate(routePath({ view: "issues", id: key }));
  },
  () => {
    if (workspaceReady && currentRoute().view === "issues" && (page.issues || page.overview))
      paint();
    else refreshOverview();
  },
);
const needsInput = createNeedsInput((list) => {
  shell.setCounts({ issues: list?.count ?? 0 });
  if (currentRoute().view === "issues") paint();
});
const approvalCount = createApprovalCount((approvals) => shell.setCounts({ approvals }));
const workflowCount = createWorkflowCount((workflows) => shell.setCounts({ workflows }));
livePoll(() => {
  if (workspaceReady) void workflowCount.refresh(currentEngine());
}, PAGE_POLL_MS);
const runnerPresence = createRunnerPresence((presence) => {
  shell.setRunners(presence);
  refreshOverview();
});
livePoll(() => {
  if (workspaceReady && settingsAreEditable()) void runnerPresence.refresh();
}, RUNNER_PRESENCE_POLL_MS);
const executionControls = createExecutionControls(reload);
const mcpStartRequest = createMcpStartRequest(reload);
const deadDeliveryRetry = createDeadDeliveryRetry(reload);
const issueBrowser = lazyPage(() => import("./issue-browser"));
const pageRenderer = lazyPage(() => import("./render"));
const runnerPage = lazyPage(async () =>
  (await import("./runners")).createRunners(shell.setSummary),
);
const evidencePage = lazyPage(async () =>
  (await import("./evidence-media")).createEvidenceMedia(paint),
);
const settingsPage = lazyPage(async () =>
  (await import("./settings-mounts")).createSettingsMounts(
    paint,
    (path) => void router.navigate(path, { replace: true }),
    shell.setSummary,
  ),
);

const loader = createPageLoader({ reader: workspaceReader, signedIn });
const page = loader.data;
let shownReader = "";

const regions = ["#top", "#banner", "#page-content", "#issue-toolbar"] as const;
const painted = new WeakMap<
  Element,
  { html: string | ReactElement; scope: string; revision: number }
>();

const closeout = emptyCloseoutView();
const logRequests = new Map<string, symbol>();
let linkedHash = "";
/* Why: The path and hash of the link ask card last scrolled to, so a repaint does not scroll
 * again.
 */
let linkedCard = "";
let phase: RenderModel["phase"] = "loading";
let error: string | null = null;
let stopPolling: (() => void) | null = null;
let workspaceReady = false;
let booted = false;
let shownPath = router.state.location.pathname;
let shownSearch = router.state.location.search;
const selectedIssueIds = new Set<string>();
const bulkArchive = createBulkArchive({ selected: selectedIssueIds, reload: () => refresh() });
let currentIssueId: string | undefined;
let showAllDone = false;

registerChatFilters(paint);
for (const breakpoint of [wideIssue, mobileIssue])
  breakpoint.addEventListener("change", () => {
    if (openIssue(currentRoute())) paint();
  });
document.addEventListener("click", onClick);
document.addEventListener(
  "toggle",
  (event) => {
    const log = event.target;
    if (log instanceof HTMLDetailsElement && log.open && log.hasAttribute("data-live-log")) {
      if (loadOpenLogs()) paint();
    }
  },
  true,
);
document.addEventListener("submit", (event) => {
  if (
    submitVisualReviewAsk(event, reload) ||
    submitQuestionAnswer(event, reload) ||
    submitSessionMessage(event, reload)
  )
    return;
  submitLinkAsk(event, reload);
});
document.addEventListener("input", (event) => {
  const target = event.target;
  if (target instanceof HTMLInputElement && target.dataset.issueSearchField !== undefined) {
    setIssueFilter({ query: target.value });
    return;
  }
  if (target instanceof HTMLInputElement && target.dataset.mergeSearch !== undefined)
    setMergeSearch({ q: target.value });
  rememberLinkAskDraft(event.target);
  rememberQuestionAnswerDraft(event.target);
  syncSplitFeedback(event.target);
  rememberSessionMessageDraft(event.target);
});
document.addEventListener("keydown", (event) => {
  const tab = event.target instanceof HTMLElement && event.target.closest(".issue-tabs [role=tab]");
  if (tab) {
    const tabs = [...document.querySelectorAll<HTMLButtonElement>(".issue-tabs [role=tab]")];
    const index = tabs.findIndex((button) => button === tab);
    const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: tabs.length - 1 }[
      event.key
    ];
    if (next !== undefined) {
      event.preventDefault();
      tabs[(next + tabs.length) % tabs.length]?.click();
      return;
    }
  }
  steerShortcut(event);
});
document.addEventListener("change", (event) => rememberLinkAskDraft(event.target));
subscribePluginPages(() => {
  if (currentRoute().view === "page") paint();
});
// Why: Check and question links can target a section outside the current tab.
window.addEventListener("hashchange", () => {
  if (openIssue(currentRoute())) {
    paint();
    if (location.hash === "#transcript") void syncRunTranscript(paint);
  }
});
router.subscribe((state) => {
  if (state.location.pathname === shownPath) {
    if (state.location.search === shownSearch) return;
    const swapped =
      showsBoard(currentRoute(), shownSearch) !== showsBoard(currentRoute(), state.location.search);
    shownSearch = state.location.search;
    if (swapped) {
      routeChanged();
      return;
    }
    paint();
    return;
  }
  selectedIssueIds.clear();
  currentIssueId = undefined;
  showAllDone = false;
  shownPath = state.location.pathname;
  shownSearch = state.location.search;
  routeChanged();
  window.scrollTo({ top: 0, behavior: "instant" });
  if (document.activeElement?.matches("[data-settings-search]")) return;
  document.querySelector<HTMLElement>("#content")?.focus({ preventScroll: true });
});
document.addEventListener("change", (event) => {
  const target = event.target;
  if (target instanceof HTMLSelectElement && target.dataset.checkAttempt) {
    closeout.attempt[target.dataset.checkAttempt] = Number(target.value);
    paint();
    return;
  }
  if (target instanceof HTMLSelectElement && target.dataset.issueProjectFilter !== undefined) {
    setIssueFilter({ project: target.value });
    closeIssuePicker(target);
    return;
  }
  if (target instanceof HTMLSelectElement && target.dataset.issueAgentFilter !== undefined) {
    setIssueFilter({ agent: target.value });
    closeIssuePicker(target);
    return;
  }
  if (!(target instanceof HTMLSelectElement) || target.dataset.routePicker === undefined) return;
  const path = appPath(target.value);
  if (path !== null && parseRoute(path).view === "issues") void router.navigate(path);
});

void boot();

async function boot(): Promise<void> {
  const ready = await initializeWorkspaceAccess(
    () => shownSettingsPage(currentRoute()),
    shell.setSummary,
  );
  workspaceReady = ready;
  shell.setAuthenticated(workspaceReady, workspaceName());
  shownReader = workspaceReader();
  if (!workspaceReady) return;
  try {
    const destination = sessionStorage.getItem("paws.settingsReturn");
    sessionStorage.removeItem("paws.settingsReturn");
    if (destination?.startsWith("/workspace/"))
      await router.navigate(destination, { replace: true });
    else {
      const back = signInReturn();
      if (back !== null) await router.navigate(back, { replace: true });
    }
  } catch (caughtError1) {
    journalCaught(caughtError1, "main.boot.getItem", null);
  }
  booted = true;
  phase = "loading";
  if (settingsAreEditable()) void runnerPresence.refresh();
  const reader = workspaceReader();
  void loadAgents(currentEngine()).then((listed) => {
    if (listed && workspaceReader() === reader) {
      setInstalledAgents(listed.agents.length > 0);
      if (!followSettingsRedirect()) paint();
    }
  });
  if (followSettingsRedirect()) return;
  paint();
  await reload();
}

function routeChanged(): void {
  loader.navigate();
  if (workspaceReady && followSettingsRedirect()) return;
  const route = currentRoute();
  shell.setSummary(null);
  const resource = showsBoard(route, router.state.location.search)
    ? "overview"
    : routeResource(route);
  const shown =
    route.view === "question"
      ? false
      : resource === "issue"
        ? openDetail({ route, issue: page.issue })
        : resource === "issues"
          ? page.issues !== null
          : resource === "overview"
            ? page.overview !== null
            : resource === "mergeQueue"
              ? page.mergeQueue !== null
              : resource === "evidenceGallery"
                ? page.evidenceList !== null
                : resource === "evidence"
                  ? page.evidence?.evidence.id === openEvidence(route) ||
                    page.missingEvidence === openEvidence(route)
                  : resource === "approvals"
                    ? page.approvals !== null
                    : resource === "approval"
                      ? openApproval(route)
                      : true;
  phase = shown ? "ready" : "loading";
  error = null;
  paint();
  if (!booted) return;
  void reload();
}

async function reload(): Promise<void> {
  await refresh();
}

async function refresh(): Promise<boolean> {
  const route = currentRoute();
  if (route.view === "question") {
    schedule();
    await followQuestion(route.id);
    return false;
  }
  if (routeResource(route) === null) {
    schedule();
    return false;
  }
  void needsInput.refresh(currentEngine());
  void approvalCount.refresh(currentEngine());
  const loaded = await loader.load(
    showsBoard(route, router.state.location.search) ? { view: "overview" } : route,
  );
  if (loaded === "stale" || loaded === "signed-out") return false;
  if (loaded === "applied") {
    const key = itemLinkTarget(route, page.issue);
    if (key !== null) {
      const { search, hash } = router.state.location;
      void router.navigate(routePath({ view: "issues", id: key }) + search + hash, {
        replace: true,
      });
      return false;
    }
    phase = "ready";
    error = null;
  } else {
    error = loaded.error;
    phase = "error";
  }
  paint();
  void syncRunTranscript(paint);
  schedule();
  return loaded === "applied";
}

function openApproval(route: Route): boolean {
  return (
    route.view === "approvals" &&
    route.id !== null &&
    (page.approval?.approval.questionId === route.id || page.missingApproval === route.id)
  );
}

function openEvidence(route: Route): string | null {
  return route.view === "evidence" ? route.id : null;
}

function openIssue(route: Route): string | null {
  return route.view === "issues" ? route.id : null;
}

async function signedIn(response: Response): Promise<boolean> {
  if (response.status !== 401) return true;
  workspaceReady = await initializeWorkspaceAccess(
    () => shownSettingsPage(currentRoute()),
    shell.setSummary,
  );
  shell.setAuthenticated(workspaceReady, workspaceName());
  readerChanged();
  return workspaceReady;
}

function readerChanged(): void {
  if (workspaceReader() === shownReader) return;
  shownReader = workspaceReader();
  newWork.resetReader();
  loader.reset();
  closeout.logs = {};
  closeout.issueCheck = {};
  logRequests.clear();
  closeout.filing = {};
  needsInput.reset();
  approvalCount.reset();
  workflowCount.reset();
  runnerPresence.reset();
  phase = "loading";
  error = null;
  if (!workspaceReady || followSettingsRedirect()) return;
  paint();
  if (settingsAreEditable()) void runnerPresence.refresh();
  void reload();
}

function pageData(): (RunEvidenceSource & { items: StatusItem[] }) | null {
  const route = currentRoute();
  if (page.issue && openDetail({ route, issue: page.issue }))
    return { ...page.issue, items: [page.issue.issue, ...page.issue.earlierSessions] };
  return null;
}

async function followQuestion(id: string): Promise<void> {
  const shown = router.state.location.pathname;
  const reader = workspaceReader();
  const stale = () => router.state.location.pathname !== shown || workspaceReader() !== reader;
  try {
    const response = await fetch(questionPath(id), {
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (!(await signedIn(response))) return;
    if (stale()) return;
    if (response.status === 404) {
      void router.navigate("/issues", { replace: true });
      return;
    }
    if (!response.ok) throw new Error(await errorText(response));
    const target = questionTarget(id, await response.json());
    if (stale()) return;
    const { search } = router.state.location;
    void router.navigate(
      `${routePath({ view: "issues", id: target.issueId })}${search}${target.hash}`,
      { replace: true },
    );
    return;
  } catch (caught) {
    journalCaught(caught, "main.followQuestion.fetch", null);
    if (stale()) return;
    error = caught instanceof Error ? caught.message : "Could not open the link";
    phase = "error";
  }
  paint();
}

function followSettingsRedirect(): boolean {
  const pathname = router.state.location.pathname;
  const path = pathname.slice(routerBase(pathname).length);
  const { search } = router.state.location;
  const route = currentRoute();
  const target =
    (route.view === "projects" &&
      (!settingsAreEditable() || (route.id !== null && !hasProjects()))) ||
    (currentRoute().view === "runners" && !settingsAreEditable())
      ? "/"
      : settingsRedirect(path);
  if (target === null) return false;
  void router.navigate(`${target}${search}`, { replace: true });
  return true;
}

function detailAnchor() {
  return location.hash === "#issue-questions" || location.hash === "#issue-closeout";
}

function schedule(): void {
  stopPolling?.();
  stopPolling = null;
  const route = currentRoute();
  if (routeResource(route) === null) return;
  if (route.view === "evidence") return;
  const stopReload = livePoll(() => void reload(), PAGE_POLL_MS);
  const stopLiveIssue = openIssue(route)
    ? livePoll(() => {
        if (!openDetail({ route: currentRoute(), issue: page.issue })) return;
        if (
          !page.issue?.verdicts.some((entry) =>
            attemptsOf(entry)
              .at(-1)
              ?.checks.some((check) => check.state === "running"),
          )
        )
          return;
        void reload();
        loadOpenLogs(true);
      }, 2000)
    : null;
  const stopClock =
    openIssue(route) || route.view === "mergeQueue"
      ? livePoll(() => tickCloseoutTimes(document), 1000)
      : null;
  stopPolling = () => {
    stopReload();
    stopLiveIssue?.();
    stopClock?.();
  };
}

async function fileFindingIssue(
  itemId: string,
  reviewId: string,
  location: string,
  explanation: string,
): Promise<void> {
  const key = findingIssueKey(itemId, reviewId, { location, explanation });
  closeout.filing ??= {};
  closeout.filing[key] = { state: "sending" };
  paint();
  try {
    const response = await fetch(FINDING_ISSUE_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) },
      body: JSON.stringify({ itemId, reviewId, location, explanation }),
    });
    const body: unknown = await response.json().catch(() => null);
    const field = (name: string) =>
      typeof body === "object" && body !== null && name in body
        ? (body as Record<string, unknown>)[name]
        : undefined;
    const identifier = field("identifier");
    const url = field("url");
    const problem = field("error");
    if (!response.ok || typeof identifier !== "string")
      throw new Error(
        typeof problem === "string" ? problem : "Paws could not save the follow-up. Try again.",
      );
    closeout.filing[key] = {
      state: "filed",
      identifier,
      url: typeof url === "string" ? url : null,
    };
  } catch (caught) {
    journalCaught(caught, "main.fileFindingIssue.fetch", itemId);
    closeout.filing[key] = {
      state: "failed",
      error:
        caught instanceof Error ? caught.message : "Paws could not save the follow-up. Try again.",
    };
  }
  paint();
}

async function saveWorkChoice(
  button: HTMLButtonElement,
  path: string,
  body: object,
): Promise<void> {
  button.disabled = true;
  try {
    const response = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) },
      body: JSON.stringify(body),
    });
    if (!response.ok && response.status !== 409)
      throw new Error("Could not save. Check your access and try again.");
    await reload();
  } catch {
    button.disabled = false;
    const notice = document.createElement("span");
    notice.setAttribute("role", "alert");
    notice.textContent = "Could not save. Check your access and try again.";
    button.after(notice);
  }
}

async function decideFollowUp(button: HTMLButtonElement, start: boolean): Promise<void> {
  const itemId = button.dataset["followUpItem"] ?? "";
  const version = Number(button.dataset["followUpVersion"] ?? "");
  const row = button.closest("[data-follow-up]");
  const buttons = row
    ? [...row.querySelectorAll<HTMLButtonElement>("button[data-follow-up-item]")]
    : [button];
  for (const each of buttons) each.disabled = true;
  row?.querySelector("[data-follow-up-error]")?.remove();
  try {
    const response = await fetch(start ? FOLLOW_UP_START_PATH : FOLLOW_UP_DISMISS_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) },
      body: JSON.stringify(start ? { itemId, version } : { itemId }),
    });
    if (!response.ok) {
      const body: unknown = await response.json().catch(() => null);
      const problem =
        typeof body === "object" && body !== null && "error" in body ? body.error : undefined;
      throw new Error(
        typeof problem === "string" ? problem : "Paws could not save that. Try again.",
      );
    }
    await reload();
  } catch (caught) {
    journalCaught(caught, "main.decideFollowUp.fetch", itemId);
    for (const each of buttons) each.disabled = false;
    const notice = document.createElement("span");
    notice.className = "muted";
    notice.setAttribute("role", "alert");
    notice.dataset["followUpError"] = "";
    notice.textContent =
      caught instanceof Error ? caught.message : "Paws could not save that. Try again.";
    row?.append(notice);
  }
}

async function setWorkArchived(button: HTMLButtonElement, archived: boolean): Promise<void> {
  const itemId = button.dataset["workItem"] ?? "";
  const row = button.closest<HTMLElement>(".issue-row") ?? button.parentElement;
  row?.querySelector("[data-work-archive-error]")?.remove();
  button.disabled = true;
  try {
    const response = await fetch(WORK_ARCHIVE_PATH, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) },
      body: JSON.stringify({
        itemId,
        version: Number(button.dataset["version"] ?? ""),
        archived,
      }),
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
      throw new Error(typeof body?.error === "string" ? body.error : "Paws could not save that.");
    }
    await reload();
  } catch (caught) {
    journalCaught(caught, "main.setWorkArchived.fetch", itemId);
    button.disabled = false;
    const notice = document.createElement("span");
    notice.className = "muted";
    notice.setAttribute("role", "alert");
    notice.dataset["workArchiveError"] = "";
    notice.textContent =
      caught instanceof Error ? caught.message : "Paws could not save that. Try again.";
    row?.append(notice);
  }
}

function mergeSearch(): { filter: LaneFilter; query: string } {
  const params = new URLSearchParams(router.state.location.search);
  return { filter: params.get("lanes") === "mine" ? "mine" : "all", query: params.get("q") ?? "" };
}

function setMergeSearch(change: { q?: string; lanes?: LaneFilter }): void {
  const { filter, query } = mergeSearch();
  const params = new URLSearchParams();
  const q = change.q ?? query;
  const lanes = change.lanes ?? filter;
  if (q) params.set("q", q);
  if (lanes === "mine") params.set("lanes", "mine");
  const search = params.toString();
  void router.navigate(`${routePath({ view: "mergeQueue" })}${search ? `?${search}` : ""}`, {
    replace: true,
  });
}

function signedInUserId(): string | null {
  const reader = workspaceReader();
  return reader.startsWith("[") ? ((JSON.parse(reader) as [string | null])[0] ?? null) : null;
}

let visibleIssueIds: string[] = [];
let issueListSearch = "";

function transcriptEntryKey(key: string): boolean {
  const entries = [
    ...document.querySelectorAll<HTMLElement>(".issue-layout .issue-transcript .issue-feed-entry"),
  ];
  if (!entries.length) return false;
  const index = entries.findIndex((entry) => entry === document.activeElement);
  if (key === "Enter") {
    if (index < 0) return false;
    entries[index]!.querySelector<HTMLElement>(
      ':is(summary, [data-action="section-toggle"], .section-toggle)',
    )?.click();
    return true;
  }
  const next =
    entries[index < 0 ? 0 : (index + (key === "j" ? 1 : -1) + entries.length) % entries.length]!;
  if (!next.hasAttribute("tabindex")) next.tabIndex = -1;
  next.focus();
  return true;
}

function issueShortcut(key: string): boolean {
  const route = currentRoute();
  if (route.view !== "issues" || route.id === null) return false;
  const layout = document.querySelector(".issue-layout");
  const actions = document.querySelector<HTMLDetailsElement>(
    "#issue-toolbar details[open], .issue-layout .issue-actions-menu[open]",
  );
  if (key === "Escape" && actions) {
    actions.open = false;
    actions.querySelector("summary")?.focus();
    return true;
  }
  if (layout && key === "t") {
    const tab = layout.querySelector<HTMLButtonElement>("#issue-tab-transcript");
    tab?.click();
    return !!tab;
  }
  if (layout && (key === "j" || key === "k" || key === "Enter")) return transcriptEntryKey(key);
  if (key === "Escape") {
    void router.navigate(routePath({ view: "issues", id: null }) + issueListSearch);
    return true;
  }
  if (key === "o" || key === "p") {
    const link = document.querySelector<HTMLAnchorElement>(`[data-issue-key="${key}"]`);
    link?.click();
    return link !== null;
  }
  if (key === "e") {
    const control = document.querySelector<HTMLElement>(
      "#execution-controls:not([hidden]) :is(button:not(:disabled), summary)",
    );
    control?.focus();
    return control !== null;
  }
  if (key === "[" || key === "]") {
    void navigateAdjacentIssue(route.id, key === "[" ? -1 : 1);
    return true;
  }
  return false;
}

async function navigateAdjacentIssue(id: string, direction: -1 | 1): Promise<void> {
  if (!visibleIssueIds.includes(id) && !page.issues)
    await loader.load({ view: "issues", id: null });
  const ids = visibleIssueIds.includes(id)
    ? visibleIssueIds
    : (page.issues?.issues.map((item) => item.id) ?? []);
  const index = ids.indexOf(id);
  const target = ids[index + direction];
  if (index >= 0 && target && openIssue(currentRoute()) === id)
    await router.navigate(routePath({ view: "issues", id: target }));
}

function lazyPage<T>(load: () => Promise<T>) {
  let requested = false;
  let value: T | undefined;
  let failed = false;
  return {
    get value() {
      return value;
    },
    get failed() {
      return failed;
    },
    load() {
      if (requested) return;
      requested = true;
      void load()
        .then((loaded) => {
          value = loaded;
          paint();
        })
        .catch((cause) => {
          journalCaught(cause, "main.lazyPage", null);
          failed = true;
          paint();
        });
    },
  };
}

function editingIssueTab() {
  const editor = document.activeElement;
  if (!editor?.matches('textarea, input[type="search"], input[type="text"]')) return;
  const labelledBy = editor.closest("#issue-panel")?.getAttribute("aria-labelledby");
  const tab = labelledBy && document.getElementById(labelledBy)?.dataset.tab;
  if (tab) return issueTab("#" + tab);
}

function paint(): void {
  if (!workspaceReady) return;
  const route = currentRoute();
  const shownPage = shownSettingsPage(route);
  const onboarding = route.view === "onboarding" || shownPage === "onboarding";
  const lazy = onboarding
    ? onboardingPage
    : shownPage !== null || route.view === "notebooks"
      ? settingsPage
      : route.view === "runners"
        ? runnerPage
        : route.view === "evidence" ||
            ((route.view === "issues" || route.view === "approvals") && route.id !== null)
          ? evidencePage
          : route.view === "costs"
            ? costsPage
            : route.view === "projects"
              ? projectsPage
              : route.view === "repositories"
                ? repositoriesPage
                : route.view === "page"
                  ? pluginPage
                  : route.view === "workflows" || route.view === "workflowRun"
                    ? workflowPages
                    : null;
  lazy?.load();
  const board = showsBoard(route, router.state.location.search);
  const browserList =
    !board &&
    route.view === "issues" &&
    route.id === null &&
    standaloneWorkspace() &&
    !showsBacklog(router.state.location.search);
  if (browserList) issueBrowser.load();
  const ownPage =
    onboarding ||
    board ||
    route.view === "projects" ||
    route.view === "costs" ||
    route.view === "page" ||
    route.view === "workflows" ||
    route.view === "workflowRun" ||
    route.view === "repositories";
  if (!ownPage) pageRenderer.load();
  const evidence = evidencePage.value;
  const settings = settingsPage.value;
  const chunkFailed =
    lazy?.failed || (browserList && issueBrowser.failed) || (!ownPage && pageRenderer.failed);
  const issueItem = openDetail({ route, issue: page.issue }) ? page.issue?.issue : undefined;
  const scope = issueItem
    ? JSON.stringify([
        workspaceReader(),
        issueItem.id,
        issueItem.session?.id ?? issueItem.runId ?? issueItem.workItemId,
        page.issue?.session?.messageItemId,
      ])
    : "";
  const content = document.querySelector("#page-content");
  // Why: A phase change should not take the user away from an active draft. Explicit links still win.
  const editingTab =
    scope && content && painted.get(content)?.scope === scope ? editingIssueTab() : undefined;
  const selectedTab = parseCheckHash(location.hash)
    ? "checks"
    : location.hash
      ? issueTab(location.hash)
      : (editingTab ?? phaseTab(page.issue));
  let toolbar = "";
  const model: RenderModel = {
    route,
    phase: chunkFailed ? "error" : phase,
    issues: page.issues,
    issue: page.issue,
    overview: page.overview,
    setup: page.setup,
    overviewSelection:
      selectedOverviewRow()?.querySelector<HTMLElement>("[data-overview-open]")?.dataset
        .overviewOpen,
    mergeQueue: page.mergeQueue,
    mergeLanes: { ...mergeSearch(), ...mergeRows, userId: signedInUserId() },
    evidenceList: page.evidenceList,
    evidence: page.evidence,
    missingEvidence: page.missingEvidence,
    approvals: page.approvals,
    approval: page.approval,
    missingApproval: page.missingApproval,
    error: chunkFailed ? "Could not load this page. Reload to try again" : error,
    engineUrl: currentEngine(),
    closeout,
    issueViewMode: "detailed",
    issueTab: selectedTab,
    issueRailDefault: railDefault(),
    mediaInfo: evidence?.info,
  };
  if (mobileIssue.matches)
    model.issueToolbar = (actions) => {
      toolbar = actions;
    };
  const CostsPage = costsPage.value;
  const RepositoriesPage = repositoriesPage.value;
  const PluginDataPage = pluginPage.value;
  const Onboarding = onboardingPage.value;
  const ProjectsPage = projectsPage.value?.ProjectsPage;
  const ProjectControls = projectsPage.value?.ProjectControls;
  const view = board
    ? {
        top: "",
        banner: renderBanner(model),
        title: "Paws status · Issues",
        content: model.overview
          ? viewBoard(model.overview, model.setup, themedMarkup, model.overviewSelection, {
              control: drawsLocally()
                ? async (action, workItemId, version) => {
                    const queued = await sendExecutionControl(workItemId, action, {
                      workItemId,
                      version,
                    });
                    await reload();
                    return queued;
                  }
                : undefined,
              focusSearch: focusFilterOnSlash,
              newWork,
              search: router.state.location.search,
              update: (search) =>
                void router.navigate(routePath({ view: "issues", id: null }) + search, {
                  replace: true,
                }),
              summary: (total, needs) =>
                shell.setSummary(
                  needs
                    ? {
                        tone: "warn",
                        label: needs + (needs === 1 ? " needs you" : " need you"),
                        detail: total + (total === 1 ? " issue" : " issues") + " shown",
                      }
                    : {
                        tone: "accent",
                        label: total + (total === 1 ? " issue" : " issues") + " shown",
                      },
                ),
            })
          : renderPending(model),
      }
    : route.view === "overview"
      ? {
          top: "",
          banner: renderBanner(model),
          title: "Paws status · Overview",
          content:
            model.overview && pageRenderer.value
              ? createElement(Inbox, {
                  key: workspaceReader(),
                  overview: model.overview,
                  setup: model.setup,
                  search: router.state.location.search,
                  navigate: (url, replace = false) => void router.navigate(url, { replace }),
                  renderConversation: (detail) =>
                    pageRenderer.value!.inboxConversation(detail, closeout),
                  summary: shell.setSummary,
                  seen: (id) => void needsInput.seen(currentEngine(), id, readCsrfToken(document)),
                })
              : renderPending(model),
        }
      : browserList && model.issues && pageRenderer.value && issueBrowser.value
        ? {
            top: "",
            banner: renderBanner(model),
            title: "Paws status · Issues",
            content: createElement(issueBrowser.value.IssueBrowser, {
              key: workspaceReader(),
              list: model.issues,
              merge: model.mergeQueue,
              newWork,
              local: drawsLocally(),
              viewer: signedInUserId(),
              reload,
              search: router.state.location.search,
              savedOwner: savedIssueOwner(),
              open: (id: string, hash: string) => {
                issueListSearch = router.state.location.search;
                void router.navigate(routePath({ view: "issues", id }) + hash);
              },
              updateSearch: (search: string, owner: "all" | "mine") => {
                if (savedIssueOwner() !== owner) {
                  try {
                    localStorage.setItem(issueOwnerStorage(), owner);
                  } catch (caught) {
                    journalCaught(caught, "main.setIssueFilter.owner", null);
                  }
                }
                if (search === router.state.location.search) return;
                shownSearch = search;
                void router.navigate(routePath({ view: "issues", id: null }) + search, {
                  replace: true,
                });
              },
              describe: pageRenderer.value.issueStatusText,
            }),
          }
        : onboarding && Onboarding
          ? {
              top: "",
              banner: "",
              title: "Paws status · Onboarding",
              content: createElement(Onboarding, {
                key: workspaceReader(),
                summary: shell.setSummary,
              }),
            }
          : route.view === "costs" && CostsPage
            ? {
                top: "",
                banner: "",
                title: "Paws status · Costs",
                content: createElement(CostsPage, {
                  key: workspaceReader(),
                  admin: settingsAreEditable(),
                }),
              }
            : route.view === "projects" && ProjectsPage
              ? {
                  top: "",
                  banner: "",
                  title: "Paws status · Projects",
                  content:
                    ProjectControls &&
                    settingsAreEditable() &&
                    hasProjects() &&
                    new URLSearchParams(router.state.location.search).get("view") !== "setup"
                      ? createElement(ProjectControls, {
                          key: workspaceReader(),
                          id: route.id,
                          summary: shell.setSummary,
                          select: (id: string) =>
                            void router.navigate(routePath({ view: "projects", id })),
                        })
                      : createElement(ProjectsPage, {
                          key: workspaceReader(),
                          admin: settingsAreEditable(),
                        }),
                }
              : route.view === "repositories" && RepositoriesPage
                ? {
                    top: "",
                    banner: "",
                    title: `Paws status · ${route.id ?? "Repositories"}`,
                    content: createElement(RepositoriesPage, {
                      key: workspaceReader(),
                      repository: route.id,
                      summary: shell.setSummary,
                      local: localWorkspace(),
                      admin: settingsAreEditable(),
                    }),
                  }
                : route.view === "page" && PluginDataPage
                  ? {
                      top: "",
                      banner: "",
                      title: `Paws status · ${pluginPageTitle(route.plugin)}`,
                      content: createElement(PluginDataPage, {
                        key: `${workspaceReader()} ${route.plugin}`,
                        plugin: route.plugin,
                        search: router.state.location.search,
                        show: (search: string) =>
                          void router.navigate(routePath(route) + search, { replace: true }),
                      }),
                    }
                  : (route.view === "workflows" || route.view === "workflowRun") &&
                      workflowPages.value
                    ? {
                        top: "",
                        banner: "",
                        title: "Paws status · Workflows",
                        content:
                          route.view === "workflowRun"
                            ? createElement(workflowPages.value.WorkflowRun, {
                                key: `${workspaceReader()} ${route.id}`,
                                id: route.id,
                              })
                            : createElement(workflowPages.value.WorkflowsPage, {
                                key: workspaceReader(),
                                tab: route.tab ?? "runs",
                                admin: settingsAreEditable(),
                                search: router.state.location.search,
                                show: (search: string) =>
                                  void router.navigate(routePath(route) + search, {
                                    replace: true,
                                  }),
                              }),
                      }
                    : ((ownPage || browserList
                        ? null
                        : pageRenderer.value?.render({
                            ...model,
                            backlog:
                              route.view === "issues" && !route.id ? listBacklog(newWork) : "",
                          })) ?? {
                        top: "",
                        banner: renderBanner(model),
                        title: "Paws status",
                        content: renderPending({
                          ...model,
                          phase: chunkFailed ? "error" : "loading",
                        }),
                      });
  const data = pageData();
  const shown =
    route.view === "evidence" && page.evidence?.evidence.id === route.id
      ? page.evidence.evidence
      : null;

  if (route.view === "overview" && page.overview !== null)
    shell.setCounts({ mergeQueue: page.overview.mergeQueueCount });
  else if (route.view === "mergeQueue" && page.mergeQueue !== null)
    shell.setCounts({
      mergeQueue: page.mergeQueue.entries.filter((entry) => entry.waitingFor !== "closeout").length,
    });
  const issueId = model.route.view === "issues" ? model.route.id : null;
  shell.setBreadcrumb(
    shown
      ? { issueId: shown.itemId, entityId: shown.id }
      : route.view === "approvals" && page.approval?.approval.questionId === route.id
        ? { issueId: null, entityId: page.approval.approval.itemId }
        : (model.route.view === "evidence" || model.route.view === "issues") && model.route.id
          ? {
              issueId: null,
              entityId: model.route.id,
              ...(issueId &&
              model.phase === "ready" &&
              !openDetail(model) &&
              model.issues &&
              !model.issues.issues.some((item) => item.id === issueId)
                ? { status: { tone: "mute" as const, label: "Unavailable" } }
                : {}),
              ...(openDetail(model) && model.issue && pageRenderer.value
                ? { status: pageRenderer.value.issueHeader(model.issue) }
                : {}),
            }
          : null,
  );
  const access = document.querySelector<HTMLElement>("#workspace-access");
  if (access && access.dataset.loaded === "true")
    access.hidden = shownPage === null || ["merging", "limits"].includes(shownPage);
  showWorkspaceSettingsPage(shownPage);
  document.title = view.title;
  setHtml("#top", view.top);
  setHtml("#banner", view.banner);
  setHtml("#issue-toolbar", toolbar);
  setHtml("#page-content", view.content, scope, editingTab === selectedTab);
  if (openDetail(model) && model.issue?.source === "live" && model.issue.costItemId)
    void needsInput.seen(currentEngine(), model.issue.costItemId, readCsrfToken(document));
  issueCosts.mount(
    document.querySelector<HTMLElement>("#issue-costs"),
    openDetail(model) && model.issue?.source === "live"
      ? (model.issue.costItemId ?? model.issue.issue.id)
      : null,
    workspaceReader(),
  );
  const localChangeRoot = document.querySelector<HTMLElement>("#issue-local-change");
  localChange.mount(
    localChangeRoot,
    openDetail(model) && model.issue?.source === "live"
      ? (localChangeRoot?.dataset.item ?? null)
      : null,
  );
  const workFilesRoot = document.querySelector<HTMLElement>("#issue-work-files");
  workFiles.mount(
    workFilesRoot,
    openDetail(model) && model.issue?.source === "live" ? model.issue : null,
  );
  issueRelations.mount(
    openDetail(model) ? document.querySelector<HTMLElement>("#issue-relations") : null,
  );
  evidence?.attach(data, currentEngine(), shown);
  applyIssueFilter();
  if (openLinkedCheck()) return;
  scrollToLinkedCard();

  settings?.mount(currentEngine());
  scrollToSettingsMatch(
    document.querySelector<HTMLElement>("#content"),
    `${location.pathname}${location.search}`,
    shownPage === null ? "" : settingsQuery(location.search),
  );
  const issueStartRoot = document.querySelector<HTMLElement>("#issue-start");
  if (issueStartRoot)
    issueStart.mount(
      issueStartRoot,
      currentEngine(),
      source(),
      model.route.view === "issues" && model.route.id === null,
    );
  const newWorkRoot = document.querySelector<HTMLElement>("#new-work");
  if (newWorkRoot)
    newWork.mount(
      newWorkRoot,
      currentEngine(),
      source(),
      model.route.view === "issues" && model.route.id === null,
    );
  const executionRoot = document.querySelector<HTMLElement>("#execution-controls");
  if (executionRoot) {
    executionControls.mount(executionRoot, currentEngine(), source());
    restoreControlFocus(executionRoot);
  } else heldControlFocus = null;
  const startRequestRoot = document.querySelector<HTMLElement>("#mcp-start-request");
  if (startRequestRoot) void mcpStartRequest.mount(startRequestRoot, currentEngine(), source());
  const deadRoot = document.querySelector<HTMLElement>("#dead-deliveries");
  if (deadRoot) deadDeliveryRetry.mount(deadRoot, currentEngine(), source());
  const runnerRoot = document.querySelector<HTMLElement>("#runner-settings");
  if (runnerRoot && model.route.view === "runners")
    runnerPage.value?.mount(runnerRoot, currentEngine(), source(), model.route.id);
  if (loadOpenLogs()) paint();
}

function drawsLocally(): boolean {
  return new URL(currentEngine()).origin === location.origin && source() === "live";
}

function currentRoute(): Route {
  const pathname = router.state.location.pathname;
  return parseRoute(pathname.slice(routerBase(pathname).length));
}

function source(): string {
  return "live";
}

function appPath(href: string): string | null {
  const url = new URL(href, location.href);
  const base = routerBase(location.pathname);
  if (url.origin !== location.origin) return null;
  if (base && url.pathname !== base && !url.pathname.startsWith(`${base}/`)) return null;
  const path = url.pathname.slice(base.length) || "/";
  return matchRoute(path) ? `${path}${url.search}` : null;
}

function signInReturn(): string | null {
  const stored = takeSignInReturn();
  if (stored === null) return null;
  const path = appPath(stored);
  return path === null ? null : `${path}${new URL(stored, location.href).hash}`;
}

function playReviewVideo(event: MouseEvent, target: Element): boolean {
  const id = target.closest<HTMLElement>("[data-review-video]")?.dataset.reviewVideo;
  const files = [...(page.approval?.approval.evidence ?? []), ...(page.issue?.evidence ?? [])];
  const evidence = files.find((entry) => entry.id === id);
  if (!evidence || !evidencePage.value) return false;
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return false;
  event.preventDefault();
  evidencePage.value.play(evidence, currentEngine());
  return true;
}

function followLink(event: MouseEvent, target: Element): void {
  const link = target.closest("a[href]");
  if (
    !(link instanceof HTMLAnchorElement) ||
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey ||
    link.target ||
    link.hasAttribute("download") ||
    link.getAttribute("href")?.startsWith("#")
  )
    return;
  const path = appPath(link.href);
  if (path === null) return;
  const route = currentRoute();
  if (route.view === "issues" && route.id === null && openIssue(parseRoute(path))) {
    visibleIssueIds = Array.from(
      document.querySelectorAll<HTMLElement>("[data-issue-id]:not([hidden])"),
      (row) => row.dataset.issueId!,
    );
    issueListSearch = router.state.location.search;
  }
  event.preventDefault();
  void router.navigate(`${path}${new URL(link.href).hash}`);
}

function scrollToLinkedCard(): void {
  const key = `${location.pathname}${location.hash}`;
  if (!detailAnchor() && !linkAskAnchor(location.hash)) {
    linkedCard = "";
    return;
  }
  if (key === linkedCard) return;
  const card = document.getElementById(location.hash.slice(1));
  if (card === null) return;
  linkedCard = key;
  scrollToIssueSection(card);
}

function setHtml(
  selector: (typeof regions)[number],
  html: string | ReactElement,
  scope = "",
  keepEditor = false,
): void {
  const element = document.querySelector(selector);
  if (!element) return;
  const previous = painted.get(element);
  const sameScope = previous?.scope === scope;
  if (sameScope && previous.html === html) return;
  const focus = sameScope && selector === "#page-content" ? captureFocus(element) : null;
  const restoreReview = selector === "#page-content" ? holdReviewDecision(element) : null;
  const chat = selector === "#page-content" ? captureChat(element) : null;
  const logs = selector === "#page-content" ? captureLogs(element) : [];
  const scroll = selector === "#page-content" ? window.scrollY : 0;
  // Why: Remounting an editor dismisses the phone keyboard even if focus is restored immediately.
  const revision = keepEditor && sameScope ? previous.revision : (previous?.revision ?? 0) + 1;
  painted.set(element, { html, scope, revision });
  if (selector === "#page-content") {
    evidencePage.value?.detach();
    workFiles.detach();
  }
  renderMarkup(element, html, { preserveEdits: sameScope, markupKey: revision });
  if (selector !== "#page-content") return;
  window.scrollTo({ top: scroll, behavior: "instant" });
  mountCheckReaders(element);
  restoreLogs(element, logs);
  restoreChat(element, chat);
  restoreReview?.();
  restoreFocus(element, focus);
}

type HeldFocus =
  | {
      kind: "action";
      action: string;
      item: string;
      check: string;
      stream: string | null;
      attempt: string | null;
    }
  | { kind: "log"; key: string }
  | { kind: "href"; href: string }
  | { kind: "tab"; text: string }
  | { kind: "picker"; label: string }
  | { kind: "control"; control: string }
  | { kind: "id"; id: string };

let heldControlFocus: string | null = null;

function captureFocus(root: Element): HeldFocus | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !root.contains(active)) return null;
  if (active instanceof HTMLAnchorElement) {
    const href = active.getAttribute("href");
    if (href) return { kind: "href", href };
  }
  if (active.getAttribute("role") === "tab") return { kind: "tab", text: active.textContent ?? "" };
  if (active.matches("select[data-route-picker]"))
    return { kind: "picker", label: active.getAttribute("aria-label") ?? "" };
  const log = active.closest("[data-log]")?.getAttribute("data-log");
  if (log) return { kind: "log", key: log };
  if (active.closest("#execution-controls"))
    return { kind: "control", control: active.getAttribute("data-control") ?? "summary" };
  const holder = active.closest("[data-action][data-item][data-check]");
  if (!(holder instanceof HTMLElement)) return active.id ? { kind: "id", id: active.id } : null;
  const action = holder.getAttribute("data-action");
  const item = holder.getAttribute("data-item");
  const check = holder.getAttribute("data-check");
  if (!action || !item || !check) return null;
  return {
    kind: "action",
    action,
    item,
    check,
    stream: holder.getAttribute("data-stream"),
    attempt: holder.getAttribute("data-attempt"),
  };
}

function restoreFocus(root: Element, held: HeldFocus | null): void {
  heldControlFocus = held?.kind === "control" ? held.control : null;
  const target = held === null ? null : findHeld(root, held);
  if (!(target instanceof HTMLElement)) return;
  target.focus({ preventScroll: true });
}

function restoreControlFocus(root: HTMLElement): void {
  const control = heldControlFocus;
  heldControlFocus = null;
  if (control === null) return;
  const target =
    control === "summary"
      ? root.querySelector("summary")
      : root.querySelector(`[data-control="${CSS.escape(control)}"]`);
  if (target instanceof HTMLElement) target.focus({ preventScroll: true });
}

function findHeld(root: Element, held: HeldFocus): Element | null {
  if (held.kind === "tab")
    return (
      [...root.querySelectorAll('[role="tab"]')].find((node) => node.textContent === held.text) ??
      null
    );
  if (held.kind === "picker")
    return (
      [...root.querySelectorAll("select[data-route-picker]")].find(
        (node) => node.getAttribute("aria-label") === held.label,
      ) ?? null
    );
  if (held.kind === "control") return null;
  if (held.kind === "id") return root.querySelector(`#${CSS.escape(held.id)}`);
  if (held.kind === "log") {
    for (const node of root.querySelectorAll("[data-log]")) {
      if (node.getAttribute("data-log") === held.key) return node;
    }
    return null;
  }
  if (held.kind === "href") {
    for (const link of root.querySelectorAll("a[href]")) {
      if (link.getAttribute("href") === held.href) return link;
    }
    return null;
  }
  for (const node of root.querySelectorAll("[data-action][data-item][data-check]")) {
    if (
      node.getAttribute("data-action") === held.action &&
      node.getAttribute("data-item") === held.item &&
      node.getAttribute("data-check") === held.check &&
      node.getAttribute("data-stream") === held.stream &&
      node.getAttribute("data-attempt") === held.attempt
    ) {
      return node;
    }
  }
  return null;
}

async function copyText(button: HTMLButtonElement, value: string) {
  const label = button.getAttribute("aria-label") || "Copy";
  const title = button.title;
  let result = "Copied";
  try {
    await navigator.clipboard.writeText(value);
    button.dataset.copied = "true";
  } catch (copyError) {
    journalCaught(copyError, "main.copyText", null);
    result = "Could not copy";
    button.dataset.copied = "false";
  }
  button.title = result;
  button.setAttribute("aria-label", result);
  setTimeout(() => {
    delete button.dataset.copied;
    button.setAttribute("aria-label", label);
    button.title = title;
  }, 1600);
}

function onClick(event: MouseEvent): void {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const stop = document.querySelector<HTMLDetailsElement>("#issue-toolbar details[open]");
  if (stop && !stop.contains(target)) stop.open = false;
  const preview = target.closest<HTMLButtonElement>("[data-approve-preview]");
  if (preview?.dataset.approvePreview) {
    preview.disabled = true;
    void fetch("/api/questions/preview", {
      method: "POST",
      headers: { "content-type": "application/json", "x-paws-csrf": readCsrfToken(document) },
      body: preview.dataset.approvePreview,
    })
      .then((response) => {
        if (response.ok) return refresh();
        preview.textContent = "Preview changed. Reload to review.";
        return false;
      })
      .catch(() => {
        preview.disabled = false;
        preview.textContent = "Retry approval";
      });
    return;
  }
  const actions = document.querySelector<HTMLDetailsElement>(".issue-actions-menu[open]");
  if (actions && (!actions.contains(target) || target.closest("a,button"))) actions.open = false;
  const copy = target.closest<HTMLButtonElement>("[data-copy-branch],[data-copy-issue]");
  if (copy) {
    const value = copy.dataset.copyBranch ?? copy.dataset.copyIssue;
    if (value) void copyText(copy, value);
    return;
  }
  if (playReviewVideo(event, target)) return;
  if (clickVisualReviewAsk(event, drawsLocally(), reload)) return;
  followLink(event, target);
  if (stopFromLinkAsk(event, reload)) return;
  if (dismissClosedQuestionClick(event)) return;
  if (
    discardQuestionAnswerClick(event) ||
    reviewDecisionClick(event) ||
    discardLinkAskClick(event) ||
    discardSessionMessageClick(event)
  )
    return;
  const action = target.closest("[data-action]")?.getAttribute("data-action");
  if (!action) return;
  // Why: A fold's summary opens through the page's saved view, so a refresh keeps it as shown.
  if (target.closest("summary[data-action]")) event.preventDefault();
  if (action === "transcript-filter") {
    const button = target.closest<HTMLElement>("[data-group]");
    if (button && button.getAttribute("aria-disabled") !== "true") {
      toggleTranscriptFilter(button.dataset.group ?? "");
      paint();
    }
    return;
  }
  if (action === "issue-tab") {
    const tab = target.closest<HTMLElement>("[data-tab]")?.dataset.tab;
    if (!tab) return;
    const hash = tab === phaseTab(page.issue) ? "" : "#" + tab;
    history.replaceState(history.state, "", location.pathname + location.search + hash);
    paint();
    document.getElementById("issue-tab-" + tab)?.focus({ preventScroll: true });
    if (tab === "transcript") void syncRunTranscript(paint);
    return;
  }
  if (action === "split-draft") {
    const button = target.closest<HTMLElement>("[data-split-id]");
    const splitId = button?.dataset["splitId"];
    if (splitId) {
      selectSplitDraft(splitId, Number(button.dataset["index"]));
      paint();
    }
    return;
  }
  if (action === "split-feedback") {
    const button = target.closest<HTMLElement>("[data-question-id]");
    const questionId = button?.dataset["questionId"];
    if (questionId) {
      const open = button.dataset["open"] === "true";
      openSplitFeedback(questionId, open);
      paint();
      const form = document.querySelector<HTMLElement>(
        `[data-question-answer="${CSS.escape(questionId)}"]`,
      );
      form
        ?.querySelector<HTMLElement>(
          open ? 'textarea[name="answer"]' : "[data-action=split-feedback]",
        )
        ?.focus();
    }
    return;
  }
  if (action === "refresh") {
    void reload();
    if (currentRoute().view === "runners") void runnerPage.value?.refresh();
  }
  if (action === "backlog-start" || action === "backlog-edit") {
    const id = target.closest("[data-item]")?.getAttribute("data-item");
    if (id) newWork.openProposal(id, action === "backlog-edit" ? "edit" : "start");
    return;
  }
  if (action === "issue-filter") {
    const filter = target.closest("[data-issue-filter]")?.getAttribute("data-issue-filter");
    if (
      filter === "backlog" ||
      filter === "all" ||
      filter === "active" ||
      filter === "needs" ||
      filter === "done" ||
      filter === "ci" ||
      filter === "archived"
    )
      setIssueFilter({ state: filter });
  }
  if (action === "issue-owner") {
    const mine = target.closest("[data-issue-owner]")?.getAttribute("aria-pressed") === "true";
    setIssueFilter({ owner: mine ? "all" : "mine" });
  }
  if (action === "issue-more") {
    showAllDone = !showAllDone;
    applyIssueFilter();
  }
  if (action === "merge-lanes") {
    const filter = target.closest("[data-merge-lanes]")?.getAttribute("data-merge-lanes");
    if (filter === "all" || filter === "mine") setMergeSearch({ lanes: filter });
  }
  if (action === "merge-expand") {
    toggleMergeRow(target.closest("[data-action]")!);
    paint();
    return;
  }
  if (action === "merge-search-clear") {
    setMergeSearch({ q: "" });
    document.querySelector<HTMLInputElement>("input[data-merge-search]")?.focus();
  }
  if (action === "evidence-copy") {
    const button = target.closest<HTMLButtonElement>("button[data-evidence]");
    if (button) evidencePage.value?.copyLink(button.dataset.evidence ?? "", button);
  }
  if (action === "follow-up-start" || action === "follow-up-dismiss") {
    const button = target.closest<HTMLButtonElement>("button[data-follow-up-item]");
    if (button && !button.disabled) void decideFollowUp(button, action === "follow-up-start");
    return;
  }
  if (action === "issue-pick") {
    const box = target.closest<HTMLInputElement>("input[data-issue-pick]");
    const row = box?.closest<HTMLElement>(".issue-row");
    if (!box || !row) return;
    if (box.checked) selectedIssueIds.add(box.dataset.issuePick ?? "");
    else selectedIssueIds.delete(box.dataset.issuePick ?? "");
    markIssueSelection(row);
    bulkArchive.sync(document.querySelector(".issue-list"));
    return;
  }
  if (action === "issue-bulk") {
    const button = target.closest<HTMLButtonElement>("button[data-issue-bulk]");
    const root = document.querySelector(".issue-list");
    if (button && root && !button.disabled)
      void bulkArchive.start(root, button.dataset.issueBulk === "archive");
    return;
  }
  if (action === "issue-bulk-retry") {
    void bulkArchive.retry();
    return;
  }
  if (action === "session-visibility") {
    const button = target.closest<HTMLButtonElement>("button[data-hidden]");
    if (button && !button.disabled)
      void saveWorkChoice(button, SESSION_VISIBILITY_PATH, {
        itemId: button.dataset.work,
        hidden: button.dataset.hidden === "true",
      });
    return;
  }
  if (action === "acceptance") {
    const button = target.closest<HTMLButtonElement>("button[data-decision]");
    if (button && !button.disabled) {
      const { work, review, point, decision } = button.dataset;
      void saveWorkChoice(button, ACCEPTANCE_PATH, { itemId: work, review, point, decision });
    }
    return;
  }
  if (action === "evidence-upload-retry") {
    const button = target.closest<HTMLButtonElement>("button[data-upload]");
    if (button && !button.disabled)
      void saveWorkChoice(button, "/api/evidence-uploads/retry", {
        uploadId: button.dataset.upload,
      });
    return;
  }
  if (action === "work-archive") {
    const button = target.closest<HTMLButtonElement>("button[data-work-archive]");
    if (button && !button.disabled)
      void setWorkArchived(button, button.dataset.workArchive === "archive");
    return;
  }
  const holder = target.closest("[data-item]");
  const itemId = holder?.getAttribute("data-item") ?? "";
  const attempt = Number(holder?.getAttribute("data-attempt") ?? "");
  const checkId = holder?.getAttribute("data-check") ?? "";
  if (!itemId || !Number.isInteger(attempt) || attempt < 1) return;
  if (action === "section-toggle") {
    // Why: A disclosure's summary toggles through the saved state, not natively, so a refresh keeps it.
    if (holder instanceof HTMLElement && holder.tagName === "SUMMARY") event.preventDefault();

    closeout.open[`section\n${itemId}`] = holder?.getAttribute("data-open") !== "true";
    paint();
  }
  if (action === "closeout-attempt") {
    closeout.attempt[itemId] = attempt;
    paint();
  }
  if (!checkId) return;
  const key = checkKey(itemId, attempt, checkId);
  if (action === "file-finding-issue") {
    const button = target.closest<HTMLButtonElement>("button[data-explanation]");
    if (button && !button.disabled)
      void fileFindingIssue(
        itemId,
        checkId,
        button.dataset["location"] ?? "",
        button.dataset["explanation"] ?? "",
      );
  }
  if (action === "review-rounds-toggle") {
    const rounds = earlierRoundsKey(itemId, checkId);
    closeout.open[rounds] = closeout.open[rounds] !== true;
    paint();
  }
  if (action === "issue-check-select") {
    if (closeoutChecks(itemId, attempt).some((check) => check.id === checkId)) {
      const open = holder?.getAttribute("data-open") === "true";
      (closeout.issueCheck ??= {})[`${itemId}\n${attempt}`] = open ? "" : checkId;
      paint();
    }
  }
  if (action === "toggle-check") {
    const check = closeoutChecks(itemId, attempt).find((entry) => entry.id === checkId);
    if (check) closeout.open[key] = !isOpen(closeout, itemId, attempt, check);
    paint();
  }
  if (action === "check-stream") {
    const stream = holder?.getAttribute("data-stream");
    if (stream === "stdout" || stream === "stderr") {
      closeout.stream ??= {};
      closeout.stream[key] = stream;
      paint();
    }
  }
  if (action === "wrap-output") {
    closeout.wrap[key] = !(closeout.wrap[key] ?? true);
    paint();
  }
  if (action === "toggle-live-tail") {
    closeout.expandedTail ??= {};
    closeout.expandedTail[key] = closeout.expandedTail[key] !== true;
    paint();
  }
  if (action === "copy-check-link") {
    const url = new URL(location.href);
    url.hash = checkHash(attempt, checkId);
    void navigator.clipboard?.writeText(url.href).then(
      () => flashLabel(target.closest("button"), "Copied"),
      (caughtError1) => {
        journalCaught(caughtError1, "main.onClick.writeText", itemId);
        return flashLabel(target.closest("button"), "Copy failed");
      },
    );
  }
  if (action === "check-log-full") {
    const check = closeoutChecks(itemId, attempt).find((entry) => entry.id === checkId);
    if (check)
      void loadLog(
        itemId,
        attempt,
        checkId,
        checkLogRevision(check.state, page.issue?.generatedAt),
        true,
      );
  }
  if (action === "download-output") void downloadOutput(itemId, attempt, checkId);
}

function loadOpenLogs(refreshLive = false): boolean {
  if (openIssue(currentRoute()) === null) return false;
  let started = false;
  const rows = document.querySelectorAll<HTMLElement>(
    '#page-content [data-action="toggle-check"][aria-expanded="true"], #page-content [data-action="issue-check-select"][data-open="true"]',
  );
  for (const row of rows) {
    const itemId = row.dataset.item ?? "";
    const attempt = Number(row.dataset.attempt ?? "");
    const checkId = row.dataset.check ?? "";
    const check = closeoutChecks(itemId, attempt).find((entry) => entry.id === checkId);
    if (!check || check.kind === "evidence" || check.state === "pending") continue;
    const direct = row.dataset.action === "issue-check-select";
    const live = check.state === "running";
    const revision =
      direct && live
        ? checkLogRevision(check.state, String(Math.floor(Date.now() / 2000)))
        : checkLogRevision(check.state, page.issue?.generatedAt);
    const key = checkKey(itemId, attempt, checkId);
    const previous = closeout.logs?.[key];
    if (direct && live && check.liveTail) continue;
    if (direct && live && previous?.checkState.startsWith("running:") && !refreshLive) continue;
    if (previous?.checkState === revision || logRequests.has(key)) continue;
    if (check.state === "running" && !direct) {
      const log = document.getElementById(`${row.id}-log`);
      if (!(log instanceof HTMLDetailsElement) || !log.open) continue;
      if (!previous)
        for (const stream of log.querySelectorAll<HTMLElement>("[data-follow]:not([hidden])"))
          followLog(stream);
    }
    void loadLog(
      itemId,
      attempt,
      checkId,
      revision,
      previous?.status === "loaded" && previous.full && !(direct && live),
    );
    started ||= closeout.logs?.[key]?.status === "loading";
  }
  return started;
}

async function loadLog(
  itemId: string,
  attempt: number,
  checkId: string,
  checkState: string,
  full = false,
): Promise<void> {
  const key = checkKey(itemId, attempt, checkId);
  const logs = (closeout.logs ??= {});
  const previous = logs[key];
  const runningLog =
    previous?.status === "loaded" && previous.checkState.startsWith("running:") ? previous : null;
  const request = Symbol();
  logRequests.set(key, request);
  if (!runningLog) logs[key] = { status: "loading", checkState };
  let next: CheckLogView | undefined;
  try {
    const log = await fetchLog(attempt, checkId, full);
    if (log !== null)
      next = {
        status: "loaded",
        checkState,
        findings: log.findings,
        detail: log.detail,
        stdout: log.stdout,
        stderr: log.stderr,
        truncated: log.truncated,
        full,
      };
  } catch (caught) {
    journalCaught(caught, "main.loadLog.fetch", itemId);
    const logError = caught instanceof Error ? caught.message : "Could not load the log";
    next = runningLog
      ? { ...runningLog, checkState, error: logError }
      : { status: "error", checkState, error: logError };
  }
  if (logRequests.get(key) !== request) return;
  logRequests.delete(key);
  if (!next) {
    if (logs[key]?.status === "loading") delete logs[key];
    return;
  }
  logs[key] = next;
  paint();
}

async function fetchLog(
  attempt: number,
  checkId: string,
  full: boolean,
): Promise<IssueCheckLogResponse | null> {
  const issue = openIssue(currentRoute());
  if (issue === null) throw new Error("No issue page is open");
  const reader = workspaceReader();
  const path = issueCheckLogPath(issue, attempt, checkId, { full });
  const response = await fetch(path, {
    headers: { Accept: "application/json" },
    cache: "no-store",
    signal: AbortSignal.timeout(full ? 30_000 : 8_000),
  });
  if (!(await signedIn(response))) return null;
  if (!response.ok) throw new Error(await errorText(response));
  const parsed = parseIssueCheckLogResponse(await response.json());
  if (!parsed.ok) throw new Error(parsed.error);
  return reader === workspaceReader() && issue === openIssue(currentRoute())
    ? parsed.response
    : null;
}

function closeoutVerdict(itemId: string) {
  const data = openDetail({ route: currentRoute(), issue: page.issue }) ? page.issue : null;
  return data?.verdicts.find((entry) => entry.itemId === itemId);
}

function closeoutChecks(itemId: string, attempt: number) {
  const verdict = closeoutVerdict(itemId);
  if (!verdict) return [];
  return attemptsOf(verdict).find((entry) => entry.number === attempt)?.checks ?? [];
}

function flashLabel(button: HTMLButtonElement | null, label: string): void {
  if (!button) return;
  const before = button.textContent;
  button.textContent = label;
  window.setTimeout(() => {
    button.textContent = before;
  }, 1500);
}

function openLinkedCheck(): boolean {
  const hash = location.hash;
  if (hash === linkedHash) return false;
  const linked = parseCheckHash(hash);
  if (!linked) {
    linkedHash = hash;
    return false;
  }
  const itemId = document.querySelector<HTMLElement>("#issue-closeout")?.dataset.closeoutItem;
  const verdict = itemId ? closeoutVerdict(itemId) : undefined;
  const attempt = verdict
    ? attemptsOf(verdict).find((entry) => entry.number === linked.attempt)
    : undefined;
  const check = attempt?.checks.find((entry) => entry.id === linked.checkId);
  if (!itemId || !attempt || !check) return false;
  linkedHash = hash;
  closeout.attempt[itemId] = attempt.number;
  closeout.open[checkKey(itemId, attempt.number, check.id)] = true;
  closeout.open[`section\ncloseout:${itemId}:${attempt.number}`] = true;
  (closeout.issueCheck ??= {})[`${itemId}\n${attempt.number}`] = check.id;
  if (check.kind === "rule") closeout.open[`section\nrules:${itemId}`] = true;
  paint();
  document
    .getElementById(checkAnchor(attempt.number, check.id, itemId))
    ?.scrollIntoView({ block: "start" });
  return true;
}

function closeIssuePicker(select: HTMLSelectElement): void {
  select.closest<HTMLElement>("[popover]")?.hidePopover();
  document.getElementById(`${select.id}-chip`)?.focus();
}

document.addEventListener("keydown", (event) => {
  if (
    event.defaultPrevented ||
    event.isComposing ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey ||
    event.shiftKey ||
    typing(event.target) ||
    document.querySelector(
      'dialog[open], [role="dialog"], :is(.issue-picker, .work-panel):popover-open',
    )
  )
    return;
  if (event.key === "c") {
    const open = document.querySelector<HTMLElement>(
      `[data-panel-open="${NEW_WORK_PANEL}"]:not([hidden])`,
    );
    if (!open) return;
    event.preventDefault();
    open.click();
    return;
  }
  if (!["j", "k", "x"].includes(event.key)) return;
  const target = event.target instanceof Element ? event.target : null;
  const rows = [...document.querySelectorAll<HTMLElement>(".issue-row:not([hidden])")];
  const focused = target?.closest<HTMLElement>(".issue-row")?.dataset.issueId;
  const index = rows.findIndex((row) => row.dataset.issueId === (focused ?? currentIssueId));
  const next =
    index < 0
      ? event.key === "k"
        ? rows.length - 1
        : 0
      : Math.max(
          0,
          Math.min(rows.length - 1, index + (event.key === "j" ? 1 : event.key === "k" ? -1 : 0)),
        );
  const row = rows[next];
  const id = row?.dataset.issueId;
  const link = row?.querySelector<HTMLAnchorElement>("[data-issue-open]");
  if (!id || !link || !row) return;
  event.preventDefault();
  currentIssueId = id;
  if (event.key === "x") {
    if (event.repeat || row.dataset.issueState === "backlog") return;
    if (selectedIssueIds.has(id)) selectedIssueIds.delete(id);
    else selectedIssueIds.add(id);
    markIssueSelection(row);
    link.focus();
  } else {
    link.focus({ preventScroll: true });
    row.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
});

function markIssueSelection(row: HTMLElement): void {
  const selected = selectedIssueIds.has(row.dataset.issueId ?? "");
  if (selected) row.dataset.selected = "true";
  else delete row.dataset.selected;
  row
    .querySelector("[data-issue-open]")
    ?.setAttribute("aria-description", selected ? "Selected" : "");
  const box = row.querySelector<HTMLInputElement>("input[data-issue-pick]");
  if (box) box.checked = selected;
}

const issueOwnerStorage = () => "paws.issues.owner." + workspaceReader();

function savedIssueOwner(): IssueListFilter["owner"] {
  try {
    return localStorage.getItem(issueOwnerStorage()) === "mine" ? "mine" : "all";
  } catch (caught) {
    journalCaught(caught, "main.savedIssueOwner", null);
    return "all";
  }
}

function setIssueFilter(change: Partial<IssueListFilter>): void {
  const search = router.state.location.search;
  if (change.owner !== undefined) {
    try {
      localStorage.setItem(issueOwnerStorage(), change.owner);
    } catch (caught) {
      journalCaught(caught, "main.setIssueFilter.owner", null);
    }
  }
  const savedOwner = savedIssueOwner();
  const filter = { ...issueFilterFromSearch(search, savedOwner), ...change };
  let next = issueFilterSearch(search, filter);
  if (change.owner === undefined && savedOwner === "mine" && filter.owner === "all")
    next += `${next ? "&" : "?"}owner=all`;
  if (next !== search) {
    if (showsBacklog(search) && !showsBacklog(next) && standaloneWorkspace()) {
      const params = new URLSearchParams(next);
      params.set("view", "list");
      void router.navigate(routePath(currentRoute()) + "?" + params, { replace: true });
      return;
    }
    shownSearch = next;
    void router.navigate(`${routePath(currentRoute())}${next}${location.hash}`, {
      replace: true,
    });
  }
  applyIssueFilter(next);
}

function applyIssueFilter(search = router.state.location.search): void {
  const root = document.querySelector(".issue-list");
  if (!root) return;
  const filter = issueFilterFromSearch(search, savedIssueOwner());
  const viewerId = signedInUserId();
  const mine = root.querySelector<HTMLButtonElement>("[data-issue-owner]");
  if (mine) {
    mine.setAttribute("aria-pressed", String(filter.owner === "mine"));
    mine.textContent = filter.owner === "mine" ? "Mine" : "+ Mine";
  }
  for (const [kind, label] of [
    ["project", "Project"],
    ["agent", "Agent"],
  ] as const) {
    const picker = root.querySelector<HTMLSelectElement>(`select[data-issue-${kind}-filter]`);
    const match = [...(picker?.options ?? [])].find((option) => option.value === filter[kind]);
    if (!match) filter[kind] = "";
    if (picker) picker.value = filter[kind];
    const chip = root.querySelector(`#issue-${kind}-chip`);
    if (chip) {
      chip.textContent = filter[kind] ? `${label}: ${match?.textContent}` : `+ ${label}`;
      chip.setAttribute("title", chip.textContent);
      chip.toggleAttribute("data-active", filter[kind] !== "");
    }
  }
  const field = root.querySelector<HTMLInputElement>("[data-issue-search-field]");
  if (field && field.value !== filter.query) field.value = filter.query;

  const counts = { backlog: 0, all: 0, active: 0, needs: 0, done: 0, ci: 0, archived: 0 };
  let visible = 0;
  for (const group of root.querySelectorAll<HTMLElement>("[data-issue-group]")) {
    let count = 0;
    const groupKey = group.dataset.issueGroup;
    for (const row of group.querySelectorAll<HTMLElement>(".issue-row")) {
      const {
        issueState: state,
        issueProject: project,
        issueAgent: agent,
        issueSearch: text,
        issueOwnerId: ownerId,
        issueArchived: archived,
      } = row.dataset;
      const isArchived = archived === "true";
      const entry = { archived: isArchived, state, group: groupKey, project, agent, text, ownerId };
      if (issueRowMatches(entry, { ...filter, state: isArchived ? "archived" : "all" }, viewerId)) {
        if (isArchived) counts.archived += 1;
        else {
          counts.all += 1;
          if (groupKey === "ci") counts.ci += 1;
          if (state === "backlog" || state === "active" || state === "needs" || state === "done")
            counts[state] += 1;
        }
      }
      const show = issueRowMatches(entry, filter, viewerId);
      if (show) count += 1;
      row.hidden = !show || (state === "done" && count > 4 && !showAllDone);
      if (row.hidden) selectedIssueIds.delete(row.dataset.issueId ?? "");
      markIssueSelection(row);
    }
    const groupCount = group.querySelector(".ds-count");
    if (groupCount) groupCount.textContent = String(count);
    group.hidden = count === 0;
    visible += count;
    const more = group.querySelector<HTMLButtonElement>('[data-action="issue-more"]');
    if (more) {
      more.closest<HTMLElement>(".ds-row")!.hidden = count <= 4;
      more.textContent = showAllDone ? "Show fewer" : `Show ${count - 4} more…`;
      more.setAttribute("aria-expanded", String(showAllDone));
    }
  }
  const empty = root.querySelector<HTMLElement>(".issue-filter-empty");
  if (empty) {
    empty.hidden = visible > 0;
    if (empty.tagName === "P")
      empty.textContent =
        filter.state === "backlog" && !root.querySelector("[data-issue-group=backlog]")
          ? "No backlog items. Choose New work and select Add to backlog."
          : "No issues match this filter.";
  }
  for (const button of root.querySelectorAll<HTMLButtonElement>("[data-issue-filter]")) {
    const state = button.dataset.issueFilter as IssueListFilter["state"];
    button.setAttribute("aria-pressed", String(state === filter.state));
    const count = button.querySelector(".ds-count");
    if (count) count.textContent = String(counts[state]);
    if (state === "ci")
      button.hidden = filter.state !== "ci" && !root.querySelector('[data-issue-group="ci"]');
  }
  if (showsBacklog(search))
    shell.setSummary({
      tone: "mute",
      label: visible + (visible === 1 ? " backlog item" : " backlog items"),
    });
  bulkArchive.sync(root);
}

function currentEngine(): string {
  return location.origin;
}

async function downloadOutput(itemId: string, attempt: number, checkId: string): Promise<void> {
  const check = closeoutChecks(itemId, attempt).find((entry) => entry.id === checkId);
  if (!check) return;
  let streams = { stdout: check.stdout ?? "", stderr: check.stderr ?? "" };
  try {
    const log = await fetchLog(attempt, checkId, true);
    if (log === null) return;
    streams = log;
  } catch (caught) {
    journalCaught(caught, "main.downloadOutput.fetchLog", itemId);
    const loaded = closeout.logs?.[checkKey(itemId, attempt, checkId)];
    if (loaded?.status === "loaded") streams = loaded;
  }
  const body = `STDOUT\n${streams.stdout}\nSTDERR\n${streams.stderr}\n`;
  const blob = new Blob([body], { type: "text/plain" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${checkId.replace(/[^A-Za-z0-9_-]/g, "_")}-${attempt}.log`;
  link.click();
  URL.revokeObjectURL(url);
}
