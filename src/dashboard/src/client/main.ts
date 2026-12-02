import { typing } from "./shortcuts";
import { mountRepositorySettings } from "./repository-settings";
import { createStorageSettings } from "./storage-settings";
import { createTelemetrySettings } from "./telemetry-settings";
import { createStorageDisk } from "./storage-disk";
import { createIssueVmSettings } from "./issue-vm-settings";
import { createCloseoutSettings } from "./closeout-settings";
import { createRunnerVmKeys } from "./runner-vm-keys";
import { createDoctorChecks } from "./doctor-checks";
import { journalCaught } from "../journal";
import { renderMarkup } from "./theme";
import { mountShell } from "./shell";

import {
  FINDING_ISSUE_PATH,
  issueCheckLogPath,
  parseIssueCheckLogResponse,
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
  checkListKey,
  type CheckLogView,
} from "./closeout";
import { captureLogs, restoreLogs } from "./log-scroll";
import { earlierRoundsKey, findingIssueKey } from "./review-findings";
import { readCsrfToken } from "./csrf";
import {
  issueFilterFromSearch,
  issueFilterSearch,
  issueRowMatches,
  openDetail,
  render,
  type IssueListFilter,
  type RenderModel,
} from "./render";
import { selectedOverviewRow } from "./shortcuts";
import type { LaneFilter } from "./merge-queue";
import {
  issueListRedirect,
  retroRedirect,
  routePath,
  matchRoute,
  parseRoute,
  routerBase,
  routeResource,
  type Route,
} from "./route";
import { livePoll, PAGE_POLL_MS } from "./poll";
import { createPageLoader, errorText } from "./page-loader";
import { settingsQuery, settingsRedirect, shownSettingsPage } from "./settings-pages";
import { scrollToSettingsMatch } from "./settings-search";

import { createAgentSettings } from "./agent-settings";
import { createSkillSettings } from "./skills";
import { createMergeSettings } from "./merge-settings";
import { createHookSettings } from "./hooks";
import { createBriefSettings } from "./brief-settings";
import { createTimeLimitSettings } from "./time-limit-settings";
import { createNotebooks } from "./notebooks";
import { createPerformance } from "./performance";
import { createQueueSettings } from "./queue-settings";
import { createSplitSettings } from "./split-settings";
import { createAgentAccountSettings } from "./agent-account-settings";
import { createSessionStart } from "./session-start";
import { createRunners } from "./runners";
import { createFindings } from "./findings";
import { createImprovements } from "./improvements-page";
import { createExecutionControls } from "./execution-controls";
import { linkAskAnchor } from "./link-ask";
import { rememberLinkAskDraft, stopFromLinkAsk, submitLinkAsk } from "./link-ask-submit";
import { rememberQuestionAnswerDraft, submitQuestionAnswer } from "./question-answer-submit";
import { clickVisualReviewAsk, submitVisualReviewAsk } from "./visual-review-ask";
import { createDeadDeliveryRetry } from "./dead-delivery-retry";
import { createBlockerCheck } from "./blocker-check";
import { createReviewDraw } from "./review-draw";
import { createEvidenceMedia } from "./evidence-media";
import type { RunEvidenceSource } from "./evidence";
import {
  initializeWorkspaceAccess,
  showWorkspaceSettingsPage,
  takeSignInReturn,
  workspaceReader,
} from "./workspace";
import { aliasApiPath, parseAliasResponse } from "../aliases";

const shell = mountShell(issueShortcut);
const router = shell.router;

const settings = createAgentSettings(() => paint());
const skillSettings = createSkillSettings();
const mergeSettings = createMergeSettings(() => paint());
const hookSettings = createHookSettings();
const briefSettings = createBriefSettings();
const storageSettings = createStorageSettings();
const telemetrySettings = createTelemetrySettings();
const storageDisk = createStorageDisk();
const performancePage = createPerformance();
const issueVmSettings = createIssueVmSettings();
const closeoutSettings = createCloseoutSettings();
const runnerVmKeys = createRunnerVmKeys();
const doctorChecks = createDoctorChecks();
const timeLimitSettings = createTimeLimitSettings();
const queueSettings = createQueueSettings(() => settings.stale());
const splitSettings = createSplitSettings();
const notebooks = createNotebooks();
const agentAccountSettings = createAgentAccountSettings();
const sessionStart = createSessionStart(reload);
const runners = createRunners();
const findings = createFindings();
const improvements = createImprovements({
  counted: (total) => shell.setCounts({ improvements: total }),
  go: (route) => void router.navigate(routePath(route)),
});
const executionControls = createExecutionControls(reload);
const deadDeliveryRetry = createDeadDeliveryRetry(reload);
const blockerCheck = createBlockerCheck(reload);
const reviewDraw = createReviewDraw(reload);
const evidence = createEvidenceMedia(() => paint());

const loader = createPageLoader({ reader: workspaceReader, signedIn });
const page = loader.data;
let shownReader = "";

const regions = ["#top", "#banner", "#page-content"] as const;
const painted = new Map<string, string>();

const closeout = emptyCloseoutView();
let linkedHash = "";
/** The path and hash of the link ask card last scrolled to, so a repaint does not scroll again. */
let linkedCard = "";
let phase: RenderModel["phase"] = "loading";
let error: string | null = null;
let stopPolling: (() => void) | null = null;
let workspaceReady = false;
let booted = false;
let shownPath = router.state.location.pathname;
let shownSearch = router.state.location.search;
const selectedIssueIds = new Set<string>();
let currentIssueId: string | undefined;
let showAllDone = false;

document.addEventListener("click", onClick);
document.addEventListener("submit", (event) => {
  if (submitVisualReviewAsk(event, reload) || submitQuestionAnswer(event, reload)) return;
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
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
  const target = event.target as HTMLElement | null;
  if (target?.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target?.tagName ?? ""))
    return;
  if (document.querySelector('[role="dialog"]')) return;
  const field = document.querySelector<HTMLInputElement>("input[data-merge-search]");
  if (currentRoute().view !== "mergeQueue" || !field) return;
  event.preventDefault();
  field.focus();
});
document.addEventListener("change", (event) => rememberLinkAskDraft(event.target));
router.subscribe((state) => {
  if (state.location.pathname === shownPath) {
    if (state.location.search === shownSearch) return;
    shownSearch = state.location.search;
    paint();
    return;
  }
  const within = [shownPath, state.location.pathname].every(
    (path) => parseRoute(path.slice(routerBase(path).length)).view === "improvements",
  );
  selectedIssueIds.clear();
  currentIssueId = undefined;
  showAllDone = false;
  shownPath = state.location.pathname;
  shownSearch = state.location.search;
  routeChanged();
  if (within) return;
  window.scrollTo({ top: 0, behavior: "instant" });
  if (document.activeElement?.matches("[data-settings-search]")) return;
  document.querySelector<HTMLElement>("#content")?.focus({ preventScroll: true });
});
document.addEventListener("change", (event) => {
  const target = event.target;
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
  workspaceReady = await initializeWorkspaceAccess(() => shownSettingsPage(currentRoute()));
  shell.setAuthenticated(workspaceReady);
  shownReader = workspaceReader();
  if (!workspaceReady) return;
  try {
    const destination = sessionStorage.getItem("paws.settingsReturn");
    sessionStorage.removeItem("paws.settingsReturn");
    if (["/workspace/integrations", "/settings/account"].includes(destination ?? ""))
      await router.navigate(destination!, { replace: true });
    else {
      const back = signInReturn();
      if (back !== null) await router.navigate(back, { replace: true });
    }
  } catch (caughtError1) {
    journalCaught(caughtError1, "main.boot.getItem", null);
  }
  booted = true;
  phase = "loading";
  paint();
  if (currentRoute().view !== "improvements") void improvements.refreshCount(currentEngine());
  await reload();
}

function routeChanged(): void {
  loader.navigate();
  const route = currentRoute();
  const resource = routeResource(route);
  const shown =
    route.view === "alias"
      ? false
      : resource === "issue"
        ? openDetail({ route, issue: page.issue })
        : resource === "issues"
          ? page.issues !== null
          : resource === "overview"
            ? page.overview !== null
            : resource === "mergeQueue"
              ? page.mergeQueue !== null
              : resource === "questions"
                ? page.questions !== null
                : resource === "question"
                  ? page.question?.question.id === openQuestion(route) ||
                    page.missingQuestion === openQuestion(route)
                  : resource === "evidenceGallery"
                    ? page.evidenceList !== null
                    : resource === "evidence"
                      ? page.evidence?.evidence.id === openEvidence(route) ||
                        page.missingEvidence === openEvidence(route)
                      : true;
  phase = shown ? "ready" : "loading";
  error = null;
  paint();
  if (!booted) return;
  void reload();
}

async function reload(): Promise<void> {
  const route = currentRoute();
  if (route.view === "alias") {
    schedule();
    return followAlias(route);
  }
  if (routeResource(route) === null) {
    schedule();
    return;
  }
  const loaded = await loader.load(route);
  if (loaded === "stale" || loaded === "signed-out") return;
  if (loaded === "applied") {
    phase = "ready";
    error = null;
  } else {
    error = loaded.error;
    phase = "error";
  }
  paint();
  schedule();
}

function openQuestion(route: Route): string | null {
  return route.view === "questions" ? route.id : null;
}

function openEvidence(route: Route): string | null {
  return route.view === "evidence" ? route.id : null;
}

function openIssue(route: Route): string | null {
  return route.view === "issues" ? route.id : null;
}

/** False when the session ended and the reader still has to sign in again. */
async function signedIn(response: Response): Promise<boolean> {
  if (response.status !== 401) return true;
  workspaceReady = await initializeWorkspaceAccess(() => shownSettingsPage(currentRoute()));
  shell.setAuthenticated(workspaceReady);
  readerChanged();
  return workspaceReady;
}

function readerChanged(): void {
  if (workspaceReader() === shownReader) return;
  shownReader = workspaceReader();
  if (document.getElementById("repositories-settings")) painted.delete("#page-content");
  loader.reset();
  closeout.logs = {};
  closeout.filing = {};
  improvements.resetCount();
  phase = "loading";
  error = null;
  if (!workspaceReady) return;
  paint();
  if (currentRoute().view !== "improvements") void improvements.refreshCount(currentEngine());
  void reload();
}

/** The open issue's sessions, runs and evidence, which its media and review draw mount from. */
function pageData(): (RunEvidenceSource & { items: StatusItem[] }) | null {
  const route = currentRoute();
  if (page.issue && openDetail({ route, issue: page.issue }))
    return { ...page.issue, items: [page.issue.issue, ...page.issue.earlierSessions] };
  return null;
}

async function followAlias(route: Extract<Route, { view: "alias" }>): Promise<void> {
  const shown = router.state.location.pathname;
  const reader = workspaceReader();
  const stale = () => router.state.location.pathname !== shown || workspaceReader() !== reader;
  try {
    const response = await fetch(aliasApiPath(route.kind, route.id), {
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (!(await signedIn(response))) return;
    if (stale()) return;
    if (response.status === 404) {
      phase = "ready";
      error = null;
    } else {
      if (!response.ok) throw new Error(await errorText(response));
      const parsed = parseAliasResponse(await response.json());
      if (!parsed.ok) throw new Error(parsed.error);
      if (stale()) return;
      const { search } = router.state.location;
      void router.navigate(
        `${routePath({ view: "issues", id: parsed.response.issueId })}${search}${location.hash}`,
        { replace: true },
      );
      return;
    }
  } catch (caught) {
    journalCaught(caught, "main.followAlias.fetch", null);
    if (stale()) return;
    error = caught instanceof Error ? caught.message : "Could not open the link";
    phase = "error";
  }
  paint();
}

function followIssueRedirect(): boolean {
  const pathname = router.state.location.pathname;
  const path = pathname.slice(routerBase(pathname).length);
  const settingsPath = settingsRedirect(path);
  const retro =
    retroRedirect(path) ??
    (settingsPath === null ? null : settingsPath.replace(/(?=#|$)/, router.state.location.search));
  if (retro !== null) {
    void router.navigate(retro, { replace: true });
    return true;
  }
  const target = issueListRedirect(path);
  if (target === null) return false;
  void router.navigate(`${target}${router.state.location.search}${location.hash}`, {
    replace: true,
  });
  return true;
}

function schedule(): void {
  stopPolling?.();
  stopPolling = null;
  const route = currentRoute();
  if (routeResource(route) === null) return;
  // Stored evidence does not change, and a repaint would interrupt the video.
  if (route.view === "evidence") return;
  stopPolling = livePoll(() => void reload(), PAGE_POLL_MS);
}

/**
 * Files a pre-existing finding in Linear, or reads the issue already filed from it. The button
 * shows the issue, or Linear's error beside it.
 */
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
        typeof problem === "string" ? problem : "The issue was not filed. Try again.",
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
      error: caught instanceof Error ? caught.message : "The issue was not filed. Try again.",
    };
  }
  paint();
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

function issueShortcut(key: string): boolean {
  const route = currentRoute();
  if (route.view !== "issues" || route.id === null) return false;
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

function paint(): void {
  if (!workspaceReady) return;
  if (followIssueRedirect()) return;
  const model: RenderModel = {
    route: currentRoute(),
    phase,
    issues: page.issues,
    issue: page.issue,
    overview: page.overview,
    overviewSelection:
      selectedOverviewRow()?.querySelector<HTMLElement>("[data-overview-open]")?.dataset
        .overviewOpen,
    alerts: page.alerts,
    mergeQueue: page.mergeQueue,
    mergeLanes: { ...mergeSearch(), userId: signedInUserId() },
    questions: page.questions,
    question: page.question,
    missingQuestion: page.missingQuestion,
    evidenceList: page.evidenceList,
    evidence: page.evidence,
    missingEvidence: page.missingEvidence,
    error,
    engineUrl: currentEngine(),
    closeout,
    mediaInfo: evidence.info,
  };
  const view = render(model);
  const route = model.route;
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
  shell.setBreadcrumb(
    shown
      ? { issueId: shown.itemId, entityId: shown.id }
      : (model.route.view === "evidence" || model.route.view === "issues") && model.route.id
        ? { issueId: null, entityId: model.route.id }
        : null,
  );
  const shownPage = shownSettingsPage(model.route);
  const access = document.querySelector<HTMLElement>("#workspace-access");
  if (access && access.dataset.loaded === "true")
    access.hidden =
      shownPage === null || ["agents", "agent-accounts", "merging", "limits"].includes(shownPage);
  showWorkspaceSettingsPage(shownPage);
  document.title = view.title;
  setHtml("#top", view.top);
  setHtml("#banner", view.banner);
  setHtml("#page-content", view.content);
  evidence.attach(data, currentEngine(), shown);
  applyIssueFilter();
  if (openLinkedCheck()) return;
  scrollToLinkedCard();

  mountRepositorySettings(currentEngine());
  const settingsRoot = document.querySelector<HTMLElement>("#agent-settings");
  if (settingsRoot) settings.mount(settingsRoot, currentEngine());
  const skillsRoot = document.querySelector<HTMLElement>("#skill-settings");
  if (skillsRoot) skillSettings.mount(skillsRoot, currentEngine());
  const mergeRoot = document.querySelector<HTMLElement>("#merge-settings");
  mergeSettings.mount(mergeRoot, currentEngine());
  const hooksRoot = document.querySelector<HTMLElement>("#hook-settings");
  if (hooksRoot) hookSettings.mount(hooksRoot, currentEngine());
  const accountsRoot = document.querySelector<HTMLElement>("#agent-account-settings");
  if (accountsRoot) agentAccountSettings.mount(accountsRoot, currentEngine());
  const queueRoot = document.querySelector<HTMLElement>("#queue-settings");
  if (queueRoot) queueSettings.mount(queueRoot, currentEngine());
  const splitRoot = document.querySelector<HTMLElement>("#split-settings");
  if (splitRoot) splitSettings.mount(splitRoot, currentEngine());
  const notebooksRoot = document.querySelector<HTMLElement>("#notebooks-page");
  if (notebooksRoot) notebooks.mount(notebooksRoot, currentEngine());
  const storageRoot = document.querySelector<HTMLElement>("#storage-settings");
  if (storageRoot) storageSettings.mount(storageRoot, currentEngine());
  const telemetryRoot = document.querySelector<HTMLElement>("#telemetry-settings");
  if (telemetryRoot) telemetrySettings.mount(telemetryRoot, currentEngine());
  const storageDiskRoot = document.querySelector<HTMLElement>("#storage-disk-settings");
  if (storageDiskRoot) storageDisk.mount(storageDiskRoot, currentEngine());
  const performanceRoot = document.querySelector<HTMLElement>("#performance-settings");
  if (performanceRoot) performancePage.mount(performanceRoot, currentEngine());
  const issueVmRoot = document.querySelector<HTMLElement>("#issue-vm-settings");
  if (issueVmRoot) issueVmSettings.mount(issueVmRoot, currentEngine());
  const closeoutRoot = document.querySelector<HTMLElement>("#closeout-settings");
  if (closeoutRoot) closeoutSettings.mount(closeoutRoot, currentEngine());
  const runnerVmKeysRoot = document.querySelector<HTMLElement>("#runner-vm-keys");
  if (runnerVmKeysRoot) runnerVmKeys.mount(runnerVmKeysRoot, currentEngine());
  const doctorRoot = document.querySelector<HTMLElement>("#doctor-checks");
  if (doctorRoot) doctorChecks.mount(doctorRoot, currentEngine());
  const timeLimitRoot = document.querySelector<HTMLElement>("#time-limit-settings");
  if (timeLimitRoot) timeLimitSettings.mount(timeLimitRoot, currentEngine());
  const briefSettingsRoot = document.querySelector<HTMLElement>("#brief-settings");
  if (briefSettingsRoot) briefSettings.mount(briefSettingsRoot, currentEngine());
  scrollToSettingsMatch(
    document.querySelector<HTMLElement>("#content"),
    `${location.pathname}${location.search}`,
    shownPage === null ? "" : settingsQuery(location.search),
  );
  const sessionRoot = document.querySelector<HTMLElement>("#linear-session-start");
  if (sessionRoot)
    sessionStart.mount(
      sessionRoot,
      currentEngine(),
      source(),
      model.route.view === "issues" && model.route.id === null,
    );
  const executionRoot = document.querySelector<HTMLElement>("#execution-controls");
  if (executionRoot) executionControls.mount(executionRoot, currentEngine(), source());
  const deadRoot = document.querySelector<HTMLElement>("#dead-deliveries");
  if (deadRoot) deadDeliveryRetry.mount(deadRoot, currentEngine(), source());
  const blockerRoot = document.querySelector<HTMLElement>("#blocker-check");
  if (blockerRoot) blockerCheck.mount(blockerRoot, currentEngine(), source());
  const drawRoot = document.querySelector<HTMLElement>("#review-draw");
  if (drawRoot) reviewDraw.mount(drawRoot, data, currentEngine(), source());
  const runnerRoot = document.querySelector<HTMLElement>("#runner-settings");
  if (runnerRoot && model.route.view === "runners")
    runners.mount(runnerRoot, currentEngine(), source(), model.route.id);
  const findingsRoot = document.querySelector<HTMLElement>("#findings-page");
  if (findingsRoot && model.route.view === "findings")
    findings.mount(findingsRoot, currentEngine(), source());
  const improvementsRoot = document.querySelector<HTMLElement>("#improvements-page");
  if (improvementsRoot && model.route.view === "improvements")
    improvements.mount(improvementsRoot, currentEngine(), model.route, workspaceReader());
  else improvements.leave();
  if (loadOpenLogs()) paint();
}

/** Screenshots from this origin can have marks drawn into them. */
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

/** The link a signed-out reader opened, so sign-in returns there instead of the overview. */
function signInReturn(): string | null {
  const stored = takeSignInReturn();
  if (stored === null) return null;
  const path = appPath(stored);
  return path === null ? null : `${path}${new URL(stored, location.href).hash}`;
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

/** A link ask link (`/dashboard/issues/PAS-633#risk`) scrolls to its card once the card is drawn. */
function scrollToLinkedCard(): void {
  const key = `${location.pathname}${location.hash}`;
  if (!linkAskAnchor(location.hash) || key === linkedCard) return;
  const card = document.getElementById(location.hash.slice(1));
  if (card === null) return;
  linkedCard = key;
  card.scrollIntoView({ block: "start" });
}

function setHtml(selector: (typeof regions)[number], html: string): void {
  const element = document.querySelector(selector);
  if (!element || painted.get(selector) === html) return;
  const focus = selector === "#page-content" ? captureFocus(element) : null;
  const logs = selector === "#page-content" ? captureLogs(element) : [];
  const scroll = selector === "#page-content" ? window.scrollY : 0;
  painted.set(selector, html);
  if (selector === "#page-content") evidence.detach();
  renderMarkup(element, html);
  if (selector !== "#page-content") return;
  window.scrollTo({ top: scroll, behavior: "instant" });
  restoreLogs(element, logs);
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
  | { kind: "picker"; label: string };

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
  const holder = active.closest("[data-action][data-item][data-check]");
  if (!(holder instanceof HTMLElement)) return null;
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
  const target = held === null ? null : findHeld(root, held);
  if (!(target instanceof HTMLElement)) return;
  target.focus({ preventScroll: true });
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

function onClick(event: MouseEvent): void {
  const target = event.target;
  if (!(target instanceof Element)) return;
  if (clickVisualReviewAsk(event, drawsLocally(), reload)) return;
  followLink(event, target);
  if (stopFromLinkAsk(event, reload)) return;
  const action = target.closest("[data-action]")?.getAttribute("data-action");
  if (!action) return;
  if (action === "refresh") {
    void reload();
    if (currentRoute().view === "runners") void runners.refresh();
  }
  if (action === "issue-filter") {
    const filter = target.closest("[data-issue-filter]")?.getAttribute("data-issue-filter");
    if (filter === "all" || filter === "active" || filter === "needs" || filter === "done")
      setIssueFilter({ state: filter });
  }
  if (action === "issue-more") {
    showAllDone = !showAllDone;
    applyIssueFilter();
  }
  if (action === "merge-lanes") {
    const filter = target.closest("[data-merge-lanes]")?.getAttribute("data-merge-lanes");
    if (filter === "all" || filter === "mine") setMergeSearch({ lanes: filter });
  }
  if (action === "merge-search-clear") {
    setMergeSearch({ q: "" });
    document.querySelector<HTMLInputElement>("input[data-merge-search]")?.focus();
  }
  if (action === "evidence-copy") {
    const button = target.closest<HTMLButtonElement>("button[data-evidence]");
    if (button) evidence.copyLink(button.dataset.evidence ?? "", button);
  }
  const holder = target.closest("[data-item]");
  const itemId = holder?.getAttribute("data-item") ?? "";
  const attempt = Number(holder?.getAttribute("data-attempt") ?? "");
  const checkId = holder?.getAttribute("data-check") ?? "";
  if (!itemId || !Number.isInteger(attempt) || attempt < 1) return;
  if (action === "section-toggle") {
    closeout.open[`section\n${itemId}`] = holder?.getAttribute("data-open") !== "true";
    paint();
  }
  if (action === "closeout-attempt") {
    closeout.attempt[itemId] = attempt;
    paint();
  }
  if (action === "closeout-expand-all") {
    const checks = closeoutChecks(itemId, attempt).filter((check) => check.kind !== "rule");
    const open = !checks.every((check) => isOpen(closeout, itemId, attempt, check));
    for (const check of checks) closeout.open[checkKey(itemId, attempt, check.id)] = open;
    closeout.open[`section\n${checkListKey(itemId, attempt)}`] = open;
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
    closeout.wrap[key] = !closeout.wrap[key];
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

function loadOpenLogs(): boolean {
  if (openIssue(currentRoute()) === null) return false;
  let started = false;
  const rows = document.querySelectorAll<HTMLElement>(
    '#page-content [data-action="toggle-check"][aria-expanded="true"]',
  );
  for (const row of rows) {
    const itemId = row.dataset.item ?? "";
    const attempt = Number(row.dataset.attempt ?? "");
    const checkId = row.dataset.check ?? "";
    const check = closeoutChecks(itemId, attempt).find((entry) => entry.id === checkId);
    // Evidence rows show no output, and a pending check has none yet.
    if (!check || check.kind === "evidence" || check.state === "pending") continue;
    const revision = checkLogRevision(check.state, page.issue?.generatedAt);
    if (closeout.logs?.[checkKey(itemId, attempt, checkId)]?.checkState === revision) continue;
    void loadLog(itemId, attempt, checkId, revision);
    started = true;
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
  const loading: CheckLogView = { status: "loading", checkState };
  logs[key] = loading;
  let next: CheckLogView;
  try {
    const log = await fetchLog(attempt, checkId, full);
    if (log === null) return;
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
    next = {
      status: "error",
      checkState,
      error: caught instanceof Error ? caught.message : "Could not load the log",
    };
  }
  // A later load of the same row replaced this one.
  if (closeout.logs?.[key] !== loading) return;
  logs[key] = next;
  paint();
}

/** One check's log from the open issue page's item. Null when the reader is signed out. */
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
  });
  if (!(await signedIn(response))) return null;
  if (!response.ok) throw new Error(await errorText(response));
  const parsed = parseIssueCheckLogResponse(await response.json());
  if (!parsed.ok) throw new Error(parsed.error);
  return reader === workspaceReader() ? parsed.response : null;
}

/** Closeout attempts and checks are only in the open issue page's detail, not in the list. */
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

/** A copied check link (`#check=<attempt>/<id>`) opens that attempt and row once, then scrolls to it. */
function openLinkedCheck(): boolean {
  const hash = location.hash;
  if (hash === linkedHash) return false;
  const linked = parseCheckHash(hash);
  if (!linked) {
    linkedHash = hash;
    return false;
  }
  const route = currentRoute();
  const fold = `section\ncloseout:${openIssue(route)}`;
  if (openDetail({ route, issue: page.issue }) && closeout.open[fold] === undefined) {
    closeout.open[fold] = true;
    paint();
    return true;
  }
  const sections = document.querySelectorAll(
    '#page-content section[aria-label="Closeout"] [data-item]',
  );
  const found = [
    ...new Set([...sections].map((element) => element.getAttribute("data-item") ?? "")),
  ].flatMap((key) => {
    const verdict = closeoutVerdict(key);
    const attempt = verdict
      ? attemptsOf(verdict).find((entry) => entry.number === linked.attempt)
      : undefined;
    return attempt?.checks.some((check) => check.id === linked.checkId) ? [{ key, attempt }] : [];
  })[0];
  if (!found) return false;
  linkedHash = hash;
  const itemId = found.key;
  const attempt = found.attempt;
  closeout.attempt[itemId] = attempt.number;
  closeout.open[checkKey(itemId, attempt.number, linked.checkId)] = true;
  paint();
  document
    .getElementById(checkAnchor(attempt.number, linked.checkId, itemId))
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
    document.querySelector('dialog[open], [role="dialog"], .issue-picker:popover-open')
  )
    return;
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
    if (event.repeat) return;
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
}

function setIssueFilter(change: Partial<IssueListFilter>): void {
  const search = router.state.location.search;
  const next = issueFilterSearch(search, { ...issueFilterFromSearch(search), ...change });
  if (next !== search) {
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
  const filter = issueFilterFromSearch(search);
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
    }
  }
  const field = root.querySelector<HTMLInputElement>("[data-issue-search-field]");
  if (field && field.value !== filter.query) field.value = filter.query;

  const counts = { all: 0, active: 0, needs: 0, done: 0 };
  let visible = 0;
  for (const group of root.querySelectorAll<HTMLElement>("[data-issue-group]")) {
    let count = 0;
    for (const row of group.querySelectorAll<HTMLElement>(".issue-row")) {
      const {
        issueState: state,
        issueProject: project,
        issueAgent: agent,
        issueSearch: text,
      } = row.dataset;
      const matches = issueRowMatches({ state, project, agent, text }, { ...filter, state: "all" });
      if (matches) {
        counts.all += 1;
        if (state === "active" || state === "needs" || state === "done") counts[state] += 1;
      }
      const show = matches && (filter.state === "all" || filter.state === state);
      if (show) count += 1;
      row.hidden = !show || (state === "done" && count > 4 && !showAllDone);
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
  if (empty) empty.hidden = visible > 0;
  for (const button of root.querySelectorAll<HTMLButtonElement>("[data-issue-filter]")) {
    const state = button.dataset.issueFilter as IssueListFilter["state"];
    button.setAttribute("aria-pressed", String(state === filter.state));
    const count = button.querySelector(".ds-count");
    if (count) count.textContent = String(counts[state]);
  }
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
