import {
  checkOutput,
  outputCommand,
  preferredStream,
  outputLines,
  streamToolbar,
  runningTestProgress,
} from "./check-output";
import { RULECHECK_RESULT_ID, RULECHECK_RESULT_LABEL } from "../rulecheck-report";
import { renderRecordedRulecheck } from "./rulecheck-result";
import { journalCaught } from "../journal";
import type {
  StatusCheck,
  StatusFailedTests,
  StatusTestSelection,
  StatusCloseoutAttempt,
  StatusVerdict,
} from "../contract";
import { dashboardPath } from "../../../dashboard-links";
import { parseEngineUrl } from "./format";
import { detailGlyph } from "./issue-detail";
import { liveCheckDetails } from "./closeout-activity";
import { ansiToHtml } from "./ansi";
import { durationLabel, esc } from "./format";

/* Why: What the reader changed on the Closeout checks. It lives outside the snapshot so the
 * five-second poll does not fold rows back up.
 */
export interface CloseoutView {
  attempt: Record<string, number>;
  open: Record<string, boolean>;
  issueCheck?: Record<string, string>;
  wrap: Record<string, boolean>;
  expandedTail?: Record<string, boolean>;
  stream?: Record<string, "stdout" | "stderr">;
  logs?: Record<string, CheckLogView>;
  filing?: Record<string, FindingFiling>;
}

export type FindingFiling =
  | { state: "sending" }
  | { state: "filed"; identifier: string; url: string | null }
  | { state: "failed"; error: string };

export type CheckLogView =
  | { status: "loading"; checkState: string }
  | { status: "error"; checkState: string; error: string }
  | {
      status: "loaded";
      error?: string;
      findings?: string;
      detail?: string;
      checkState: string;
      stdout: string;
      stderr: string;
      truncated: boolean;
      full: boolean;
    };

export function checkLogRevision(state: string, generatedAt: string | undefined): string {
  return state === "running" ? `${state}:${generatedAt}` : state;
}

export function emptyCloseoutView(): CloseoutView {
  return { attempt: {}, open: {}, wrap: {} };
}

export function checkKey(itemId: string, attempt: number, checkId: string): string {
  return `${itemId}\n${attempt}\n${checkId}`;
}

export function attemptsOf(verdict: StatusVerdict): StatusCloseoutAttempt[] {
  if (verdict.attempts && verdict.attempts.length > 0) return verdict.attempts;
  return [
    {
      number: Math.max(verdict.attempt, 1),
      decision: verdict.decision,
      startedAt: "",
      baseSha: verdict.baseSha,
      headSha: verdict.headSha,
      policyDigest: verdict.policyDigest ?? null,
      checks: verdict.checks,
    },
  ];
}

export function shownAttempt(verdict: StatusVerdict, view: CloseoutView): StatusCloseoutAttempt {
  const attempts = attemptsOf(verdict);
  const chosen = view.attempt[verdict.itemId];
  return attempts.find((entry) => entry.number === chosen) ?? attempts.at(-1)!;
}

export function isOpen(
  view: CloseoutView,
  itemId: string,
  attempt: number,
  check: StatusCheck,
): boolean {
  return view.open[checkKey(itemId, attempt, check.id)] ?? startsOpen(check);
}

function startsOpen(check: StatusCheck): boolean {
  if (check.approval?.state === "approved" || check.approval?.state === "bypassed") return false;
  return (
    checkFailed(check) ||
    (check.kind === "rule"
      ? check.active === true
      : check.state === "pending" && (!check.waiting || Boolean(check.detail)))
  );
}

export function checkHash(attempt: number, checkId: string): string {
  return `#check=${attempt}/${encodeURIComponent(checkId)}`;
}

export function parseCheckHash(hash: string): { attempt: number; checkId: string } | null {
  const match = /^#check=(\d+)\/(.+)$/.exec(hash);
  if (!match) return null;
  try {
    return { attempt: Number(match[1]), checkId: decodeURIComponent(match[2]!) };
  } catch (caughtError1) {
    journalCaught(caughtError1, "closeout.parseCheckHash.Number", null);
    return null;
  }
}

export function checkAnchor(attempt: number, checkId: string, itemId = ""): string {
  const agent = itemId.startsWith("agent:") ? "agent-" : "";
  return `${agent}check-${attempt}-${checkId.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

export function sectionToggle(key: string, open: boolean, title: string, detail: string): string {
  return `<button class="chk section-toggle${open ? " on" : ""}" type="button" data-action="section-toggle" data-item="${esc(key)}" data-attempt="1" data-open="${open}" aria-expanded="${open}">${title}<span class="muted">${esc(detail)}</span><span class="check-chevron" aria-hidden="true">${open ? "⌄" : "›"}</span></button>`;
}

export function sectionOpen(view: CloseoutView, key: string, fallback: boolean): boolean {
  return view.open[`section\n${key}`] ?? fallback;
}

export function renderCloseoutChecks(
  verdict: StatusVerdict,
  view: CloseoutView,
  engineUrl: string | null,
  snapshotTime = Date.now(),
  now = Date.now(),
): string {
  const attempts = attemptsOf(verdict);
  const attempt = shownAttempt(verdict, view);
  const rounds = [...new Set(attempts.map((entry) => entry.round ?? 1))];
  const timeline =
    attempts.length > 1
      ? `<div class="closeout-timeline"><span>Attempts</span>${rounds
          .map((round) => {
            const label = rounds.length > 1 ? `<span>Round ${round}</span>` : "";
            const tabs = attempts
              .filter((entry) => (entry.round ?? 1) === round)
              .map((entry) => {
                const on = entry.number === attempt.number;
                const number = roundAttempt(attempts, entry);
                return `<button type="button" class="closeout-chip" data-action="closeout-attempt" data-item="${esc(verdict.itemId)}" data-attempt="${entry.number}" aria-pressed="${on}" aria-label="Attempt ${number}, ${attemptLabel(entry)}"><span class="attempt-dot ${esc(entry.decision)}" aria-hidden="true"></span>${number}</button>`;
              })
              .join("");
            return `<div class="attempt-tabs" role="group" aria-label="Closeout round ${round} attempts">${label}${tabs}</div>`;
          })
          .join("")}</div>`
      : "";
  const checks = attempt.checks
    .filter((check) => check.kind !== "rule")
    .sort((a, b) => Number(checkFailed(b)) - Number(checkFailed(a)));
  if (!checks.length)
    return `${timeline}<p class="issue-meta">No checks recorded for this attempt yet.</p>`;
  const chips = checks
    .map((check) => {
      const open = isOpen(view, verdict.itemId, attempt.number, check);
      const anchor = checkAnchor(attempt.number, check.id, verdict.itemId);
      const state = check.state[0]!.toUpperCase() + check.state.slice(1);
      const glyph =
        check.state === "passed"
          ? "merged"
          : checkFailed(check)
            ? "needs_human"
            : check.state === "running"
              ? "running"
              : check.state === "skipped" || check.state === "stopped"
                ? "stopped"
                : "queued";
      const name =
        check.id === RULECHECK_RESULT_ID
          ? `${RULECHECK_RESULT_LABEL} · ${check.detail ?? ""}`
          : check.kind === "verify"
            ? check.command || check.id
            : check.id;
      const chip = `<button class="closeout-chip" id="${anchor}" type="button" data-action="toggle-check" data-item="${esc(verdict.itemId)}" data-attempt="${attempt.number}" data-check="${esc(check.id)}" aria-expanded="${open}"${open ? ` aria-controls="${anchor}-out"` : ""}><span aria-hidden="true">${detailGlyph(glyph)}</span><span class="sr-only">${esc(state)}: </span>${esc(name)}</button>`;
      if (check.state !== "running" && check.state !== "pending") return chip;
      const activity = liveCheckDetails(check, snapshotTime, now);
      const tail =
        check.state === "running" && check.liveTail
          ? liveOutput(verdict.itemId, attempt.number, check.id, check.liveTail, view)
          : "";
      return activity || tail
        ? `<div class="closeout-live-check">${chip}${activity ? `<span class="issue-meta">${activity}</span>` : ""}${tail}</div>`
        : chip;
    })
    .join("");
  const panels = checks
    .filter((check) => isOpen(view, verdict.itemId, attempt.number, check))
    .map((check) => {
      const anchor = checkAnchor(attempt.number, check.id, verdict.itemId);
      if (check.id === RULECHECK_RESULT_ID) {
        const log = view.logs?.[checkKey(verdict.itemId, attempt.number, check.id)];
        const stdout = log?.status === "loaded" ? log.stdout : check.stdout;
        const body = stdout
          ? renderRecordedRulecheck(stdout)
          : `<p class="issue-meta" role="status">${log?.status === "error" ? `Could not load ${RULECHECK_RESULT_LABEL} findings.` : "Loading findings."}</p>`;
        return `<section class="closeout-check-panel" id="${anchor}-out" aria-labelledby="${anchor}">${body}</section>`;
      }
      return `<section class="closeout-check-panel" id="${anchor}-out" aria-labelledby="${anchor}"><div class="between"><strong class="mono">${esc(check.kind === "verify" ? check.command || check.id : check.id)}</strong><span class="issue-meta">${checkMeta(check, check.state !== "running" && check.state !== "pending")}</span></div>${checkBody(verdict, attempt, check, view, engineUrl)}</section>`;
    })
    .join("");
  return `${timeline}<div class="closeout-chips" role="group" aria-label="Closeout checks">${chips}</div>${panels}`;
}

export function checkFailed(check: StatusCheck): boolean {
  return (
    ["failed", "blocked", "exhausted"].includes(check.state) &&
    check.approval?.state !== "approved" &&
    check.approval?.state !== "bypassed"
  );
}

export function roundAttempt(
  attempts: readonly StatusCloseoutAttempt[],
  attempt: StatusCloseoutAttempt,
): number {
  const round = attempt.round ?? 1;
  return attempts.filter((entry) => (entry.round ?? 1) === round && entry.number <= attempt.number)
    .length;
}

function attemptLabel(attempt: StatusCloseoutAttempt): string {
  if (attempt.decision === "accepted") return "accepted";
  if (attempt.decision === "running") return "running";
  if (attempt.decision === "blocked") return "blocked";
  if (attempt.decision === "exhausted") return "exhausted";
  return "failed";
}

export function checkCommand(check: StatusCheck) {
  if (check.kind === "verify" || check.kind === "evidence") return "";
  return check.command;
}

export function checkBody(
  verdict: StatusVerdict,
  attempt: StatusCloseoutAttempt,
  check: StatusCheck,
  view: CloseoutView,
  engineUrl: string | null,
  inline = false,
): string {
  if (check.state === "pending")
    return `<p class="issue-meta">${esc(check.detail || "Pending")}</p>`;
  if (check.kind === "evidence") return `<p class="check-command">${esc(check.command)}</p>`;
  const key = checkKey(verdict.itemId, attempt.number, check.id);
  const wrap = view.wrap[key] ?? true;
  const data = `data-item="${esc(verdict.itemId)}" data-attempt="${attempt.number}" data-check="${esc(check.id)}"`;
  const finished = check.state !== "running";
  const fullLog =
    finished && check.logPath
      ? artifactLink(verdict, attempt, check, "log", "Full log", engineUrl)
      : "";
  const log = view.logs?.[key];
  if (log?.status === "loaded" && log.detail !== undefined)
    check = { ...check, detail: log.detail };
  if (check.kind === "verify") {
    const result = log?.status === "loaded" ? (log.findings ?? check.findings) : check.findings;
    const detail = check.detail || (check.state === "running" ? "Verification in progress." : "");
    return `${detail ? `<p class="issue-fold-note">${esc(detail)}</p>` : ""}${result ? `<pre class="whitespace-pre-wrap wrap-anywhere" aria-label="Findings and evidence">${esc(result)}</pre>` : ""}`;
  }
  const evidence =
    finished && check.evidencePath
      ? artifactLink(verdict, attempt, check, "evidence", "Evidence", engineUrl)
      : "";
  const truncated = check.truncated
    ? `<p class="muted" role="note">Output was cut at the size limit. ${fullLog ? `${fullLog} has the complete output.` : "The full log is available once the check finishes."}</p>`
    : "";
  const tailOnly =
    log?.status === "loaded" && log.truncated && !log.full
      ? `<p class="muted" role="note">Showing the last 64 KB of each stream. <button class="btn sm ghost" type="button" data-action="check-log-full" ${data}>Load the full log</button></p>`
      : "";
  const error = log?.status === "loading" ? undefined : log?.error;
  const failed = error
    ? `<p class="muted" role="alert">Could not load the log: ${esc(error)}</p>`
    : "";
  const findingText = log?.status === "loaded" ? (log.findings ?? check.findings) : check.findings;
  const review = inline && check.kind === "review";
  const findings =
    review && findingText
      ? reviewResults(findingText)
      : findingText
        ? `<div class="stream"><span>Findings</span><pre class="out ${wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre"}" tabindex="0" data-log="${logKey(verdict.itemId, attempt.number, check.id, "findings")}">${esc(findingText)}</pre></div>`
        : "";
  const { terminal, empty, logStatus } = checkTerminal(
    verdict.itemId,
    attempt.number,
    check,
    view,
    {
      inline,
      download: !fullLog,
      link: true,
    },
  );
  const anchor = checkAnchor(attempt.number, check.id, verdict.itemId);
  const failures = failedTestList(check, anchor);
  // Why: The runner appends a plain-text copy of the failed tests to the execution note.
  const reason =
    inline && failures
      ? check.detail?.split("\nFailed tests (" + check.failedTests!.total + "):")[0]
      : check.detail;
  const detail =
    reason && !(inline && check.reusedFromAgentAt)
      ? `<p class="closeout-check-reason">${esc(reason)}</p>`
      : "";
  const command = checkCommand(check);
  if (inline) {
    const links =
      truncated || fullLog || evidence
        ? `<div class="check-downloads">${truncated || fullLog}${evidence}</div>`
        : "";
    const selection = testSelectionLine(check.testSelection, anchor);
    const visibleLog = review && empty ? "" : terminal;
    const pending =
      review && empty && !detail && !findings && !failed
        ? `<p class="issue-fold-note">${logStatus}</p>`
        : "";
    return `${detail}${failures}${findings}${pending}${visibleLog}${tailOnly}${failed}${links}${selection}`;
  }
  const tools = fullLog || evidence ? `<div class="row">${fullLog}${evidence}</div>` : "";
  const renderedLog = `<details class="closeout-log" id="${anchor}-log"${finished ? "" : " data-live-log"}><summary>Logs${empty ? ` · ${logStatus}` : ""}</summary>${terminal}${tailOnly}${truncated}</details>`;
  return `${detail}${command ? `<p class="mono check-command">${esc(command)}</p>` : ""}${testSelectionLine(check.testSelection, anchor)}${failures}${renderedLog}${tools}${findings}${failed}`;
}

function reviewResults(text: string) {
  // Why: Older reviews may contain free text instead of a location and priority.
  const items = text.split(/\n(?=P[0-3] )/).map((entry) => {
    const parts = /^(P[0-3]) ([^\n]+?): ([\s\S]+)$/.exec(entry);
    if (!parts) return `<li>${esc(entry)}</li>`;
    const [, priority, location, explanation] = parts;
    return `<li><div><b>${esc(priority!)}</b><code>${esc(location!)}</code></div>${esc(explanation!)}</li>`;
  });
  return `<ul class="check-findings" aria-label="Review findings">${items.join("")}</ul>`;
}

const FAILED_TESTS_SHOWN = 20;

export function testSelectionText(selection: StatusTestSelection | null | undefined): string {
  if (!selection || selection.reasons.length === 0) return "";
  const range = selection.head
    ? `${selection.base.slice(0, 7)}..${selection.head.slice(0, 7)}`
    : "";
  if (selection.mode === "selected") {
    const of = selection.total === undefined ? "" : ` of ${selection.total}`;
    const files = selection.total === undefined && selection.selected === 1 ? "file" : "files";
    const since =
      selection.selectedBy === "direct"
        ? `the change's direct tests${range ? ` at ${range}` : ""}`
        : selection.base
          ? `affected since ${range || selection.base.slice(0, 7)}`
          : "affected";
    return `Ran ${selection.selected}${of} test ${files}: ${since}`;
  }
  const more = selection.reasons.length - 1;
  return `Ran the full suite: ${selection.reasons[0]}${more > 0 ? `, and ${more} more` : ""}${range ? ` at ${range}` : ""}`;
}

function testSelectionLine(
  selection: StatusTestSelection | null | undefined,
  anchor: string,
): string {
  const text = testSelectionText(selection);
  if (!selection || !text) return "";
  const reasons = selection.reasons.map((reason) => `<li>${esc(reason)}</li>`).join("");
  return `<details class="test-selection" id="${anchor}-selection"><summary>${esc(text)}</summary><ul>${reasons}</ul></details>`;
}

function failedTestList(check: StatusCheck, anchor: string): string {
  const failed: StatusFailedTests | null | undefined = check.failedTests;
  if (!failed || failed.shown.length === 0) return "";
  const row = (test: StatusFailedTests["shown"][number], index: number) => {
    const first = test.message.split("\n").find((line) => line.trim()) ?? "";
    const kind = test.kind === "failed" ? "" : `<span class="tag">${esc(test.kind)}</span>`;
    const file = test.file ? `<span class="mono failed-test-file">${esc(test.file)}</span>` : "";
    const head = `<span class="failed-test-head"><b>${esc(test.name ?? test.file ?? "Unnamed test")}</b>${kind}</span>${test.name ? file : ""}`;
    if (test.message.trim() === first.trim())
      return `<div class="failed-test">${head}<span class="failed-test-line">${esc(first)}</span></div>`;
    return `<details class="failed-test" id="${anchor}-failure-${index}"><summary>${head}<span class="failed-test-line">${esc(first)}</span></summary><pre class="out whitespace-pre-wrap break-words">${esc(test.message)}</pre></details>`;
  };
  const rows = failed.shown.slice(0, FAILED_TESTS_SHOWN).map(row).join("");
  const rest = failed.shown.slice(FAILED_TESTS_SHOWN);
  const more = rest.length
    ? `<details class="failed-tests-more" id="${anchor}-more"><summary>${rest.length} more</summary>${rest.map((test, i) => row(test, i + FAILED_TESTS_SHOWN)).join("")}</details>`
    : "";
  const stored =
    failed.total > failed.shown.length
      ? `<p class="muted">Showing ${failed.shown.length} of ${failed.total} failed tests. The log has the rest.</p>`
      : "";
  return `<div class="failed-tests"><strong>${failed.total} failed ${failed.total === 1 ? "test" : "tests"}</strong>${rows}${more}${stored}</div>`;
}

export function checkTerminal(
  itemId: string,
  attempt: number,
  check: StatusCheck,
  view: CloseoutView,
  { inline, download, link }: { inline: boolean; download: boolean; link: boolean },
) {
  const key = checkKey(itemId, attempt, check.id);
  const log = view.logs?.[key];
  const streams = logStreams(check, log);
  const wrap = view.wrap[key] ?? true;
  const data = `data-item="${esc(itemId)}" data-attempt="${attempt}" data-check="${esc(check.id)}"`;
  const selectedStream = view.stream?.[key] ?? preferredStream(streams, check.state === "failed");
  const inactive = selectedStream === "stdout" ? "stderr" : "stdout";
  const inactiveKey = logKey(itemId, attempt, check.id, inactive);
  const empty = !streams.stdout && !streams.stderr;
  const logStatus =
    log?.status === "loading"
      ? "Loading output."
      : check.state === "running"
        ? "Waiting for output."
        : "No output.";
  const toolbar = streamToolbar(streams, selectedStream, data, wrap, !empty && download, link);
  const body = output(
    itemId,
    attempt,
    check,
    streams[selectedStream],
    wrap,
    selectedStream,
    logStatus,
    inline ? checkCommand(check) : "",
  );
  const terminal = `<div class="check-terminal" data-inactive-reader="${inactiveKey}:${check.state === "running"}">${inline ? runningTestProgress(check) : ""}${toolbar}${body}</div>`;
  return { terminal, empty, logStatus };
}

function logStreams(
  check: StatusCheck,
  log: CheckLogView | undefined,
): { stdout: string; stderr: string } {
  if (log?.status === "loaded") return { stdout: log.stdout, stderr: log.stderr };
  return { stdout: check.stdout ?? "", stderr: check.stderr ?? "" };
}

function liveOutput(
  itemId: string,
  attempt: number,
  checkId: string,
  tail: string,
  view: CloseoutView,
): string {
  const key = checkKey(itemId, attempt, checkId);
  const anchor = `${checkAnchor(attempt, checkId, itemId)}-tail`;
  const lines = tail.split("\n");
  const limit = tail.endsWith("\n") ? 9 : 8;
  const expanded = view.expandedTail?.[key] === true;
  const toggle =
    lines.length > limit
      ? `<button class="btn sm ghost" type="button" data-action="toggle-live-tail" data-item="${esc(itemId)}" data-attempt="${attempt}" data-check="${esc(checkId)}" aria-expanded="${expanded}" aria-controls="${anchor}">${expanded ? "Show less" : "Show more"}</button>`
      : "";
  const visible = expanded ? tail : lines.slice(-limit).join("\n");
  const block = outputBlock(
    esc(visible),
    false,
    ` id="${anchor}" aria-label="Live output" data-log="${logKey(itemId, attempt, checkId, "live")}"`,
  );
  return `<div class="w-full min-w-0"><div class="check-terminal">${block}</div>${toggle}</div>`;
}

function outputBlock(content: string, wrap: boolean, attributes: string): string {
  const lines = wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre";
  return `<pre class="out ${lines}" tabindex="0"${attributes}>${content}</pre>`;
}

function output(
  itemId: string,
  attempt: number,
  check: StatusCheck,
  text: string,
  wrap: boolean,
  selected: "stdout" | "stderr",
  emptyMessage: string,
  command: string,
): string {
  if (!text) return `${outputCommand(command)}<p class="issue-meta">${emptyMessage}</p>`;
  const key = logKey(itemId, attempt, check.id, selected);
  const live = check.state === "running";
  const failed = check.state === "failed";
  if (live || failed || outputLines(text) > 150) {
    return checkOutput(key, text, selected, live, { wrap, failed, command });
  }
  return (
    outputCommand(command) +
    outputBlock(ansiToHtml(text), wrap, ` aria-label="${selected}" data-log="${key}"`)
  );
}

export function transcriptHref(runId: string, engineUrl: string | null): string {
  const path = dashboardPath(`/runs/${encodeURIComponent(runId)}/transcript`);
  const engine = parseEngineUrl(engineUrl ?? "");
  return engine === null ? path : new URL(path, engine).href;
}

function artifactLink(
  verdict: StatusVerdict,
  attempt: StatusCloseoutAttempt,
  check: StatusCheck,
  kind: "log" | "evidence",
  label: string,
  engineUrl: string | null,
): string {
  const params = new URLSearchParams({
    item: verdict.itemId,
    check: check.id,
    kind,
    head: attempt.headSha ?? "",
    policy: attempt.policyDigest ?? "",
  });
  const path = `/api/closeout-artifact?${params.toString()}`;
  const engine = parseEngineUrl(engineUrl ?? "");
  const href = engine === null ? path : new URL(path, engine).href;
  const file = `${check.id.replace(/[^A-Za-z0-9_-]/g, "_")}-${attempt.number}.${kind === "log" ? "log" : "json"}`;
  return `<a href="${esc(href)}" download="${esc(file)}">${label}</a>`;
}

function logKey(itemId: string, attempt: number, checkId: string, stream: string): string {
  return `${encodeURIComponent(itemId)}:${attempt}:${encodeURIComponent(checkId)}:${stream}`;
}

function checkMeta(check: StatusCheck, showElapsed: boolean): string {
  const parts: string[] = [];
  if (showElapsed && typeof check.elapsedMs === "number")
    parts.push(durationLabel(check.elapsedMs));
  if (typeof check.tokens === "number") parts.push(tokenLabel(check.tokens));

  if (typeof check.exitCode === "number") parts.push(`exit ${check.exitCode}`);
  if (check.timedOut) parts.push(esc(check.timeoutReason || "timed out"));
  return parts.join(" · ");
}

function tokenLabel(tokens: number): string {
  if (tokens < 1000) return `${tokens} tokens`;
  return `${Number((tokens / 1000).toFixed(1))}k tokens`;
}

export function checkMark(state: string): string {
  if (state === "passed") return "✓";
  if (state === "failed" || state === "blocked" || state === "exhausted") return "✕";
  if (state === "skipped") return "–";
  if (state === "stopped") return "■";
  return "";
}
