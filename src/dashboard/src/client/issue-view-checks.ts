import type { StatusCheck, StatusVerdict } from "../contract";
import { durationLabel, esc } from "./format";
import { detailGlyph } from "./issue-detail";
import {
  attemptsOf,
  checkAnchor,
  checkBody,
  checkFailed,
  checkKey,
  shownAttempt,
  type CloseoutView,
} from "./closeout";
import { liveCheckDetails } from "./closeout-activity";
import { RULECHECK_RESULT_ID } from "../rulecheck-report";
import { renderRecordedRulecheck } from "./rulecheck-result";

const LABELS: Partial<Record<StatusCheck["state"], string>> = {
  pending: "Queued",
  running: "Running",
  passed: "Passed",
  failed: "Failed",
  skipped: "Skipped",
  stopped: "Stopped",
};

function label(check: StatusCheck) {
  if (check.id === "test") return "Tests";
  if (check.id === RULECHECK_RESULT_ID) return "Rulecheck";
  if (check.id === "independent-review") return "Independent review";
  if (check.id === "security-review") return "Security review";
  return check.id;
}

export function issueViewChecks(
  verdict: StatusVerdict,
  view: CloseoutView,
  engineUrl: string | null,
  generatedAt: string,
  detailed: boolean,
): string {
  const attempt = shownAttempt(verdict, view);
  const time = Date.parse(generatedAt);
  const checks = attempt.checks;
  const active = checks.filter((check) => check.state === "running" || check.state === "pending");
  const failed = checks.filter(checkFailed);
  const visible = detailed
    ? checks
    : [...failed, ...active.filter((check) => !failed.includes(check))];
  const running = active.filter((check) => check.state === "running").length;
  const queued = active.length - running;
  const passed = checks.filter((check) => check.state === "passed").length;
  const stats = [
    failed.length ? `${failed.length} failed` : "",
    running ? `${running} running` : "",
    queued ? `${queued} queued` : "",
    passed ? `${passed} passed` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const selectedKey = `${verdict.itemId}\n${attempt.number}`;
  const selected = detailed
    ? (checks.find((check) => check.id === view.issueCheck?.[selectedKey]) ??
      checks.find(
        (check) => view.open[checkKey(verdict.itemId, attempt.number, check.id)] === true,
      ) ??
      failed[0] ??
      checks.find((check) => check.state === "running" && check.kind !== "review") ??
      active[0] ??
      checks[0])
    : undefined;
  const rows = visible
    .map((check) => {
      const state = LABELS[check.state] ?? check.state;
      const glyph = checkFailed(check)
        ? "needs_human"
        : check.state === "passed"
          ? "merged"
          : check.state === "running"
            ? "running"
            : "queued";
      const meta =
        check.state === "running" || check.state === "pending"
          ? liveCheckDetails(check, time, Date.now())
          : typeof check.elapsedMs === "number"
            ? durationLabel(check.elapsedMs)
            : "";
      const detail =
        checkFailed(check) && check.detail
          ? `<p class="issue-meta">${esc(check.detail.trim().split("\n")[0]?.slice(0, 250) ?? "")}</p>`
          : "";
      const id = checkAnchor(attempt.number, check.id, verdict.itemId);
      return `<div class="issue-line issue-mode-check-row" role="listitem">${detailGlyph(glyph)}<div><strong>${esc(label(check))}</strong>${detail}${meta ? `<p class="issue-meta">${meta}</p>` : ""}</div><span class="issue-meta">${esc(state)}</span>${detailed ? `<button type="button" class="closeout-chip" id="${id}" data-action="issue-check-select" data-item="${esc(verdict.itemId)}" data-attempt="${attempt.number}" data-check="${esc(check.id)}" aria-pressed="${selected?.id === check.id}">View check</button>` : ""}</div>`;
    })
    .join("");
  const attempts =
    detailed && attemptsOf(verdict).length > 1
      ? `<div class="closeout-timeline" aria-label="Check attempts">${attemptsOf(verdict)
          .map(
            (entry) =>
              `<button class="closeout-chip" type="button" id="issue-attempt-${esc(verdict.itemId)}-${entry.number}" data-action="closeout-attempt" data-item="${esc(verdict.itemId)}" data-attempt="${entry.number}" aria-pressed="${entry.number === attempt.number}">Attempt ${entry.number}</button>`,
          )
          .join("")}</div>`
      : "";
  let output = "";
  if (selected) {
    const key = checkKey(verdict.itemId, attempt.number, selected.id);
    const log = view.logs?.[key];
    const stdout = log?.status === "loaded" ? log.stdout : selected.stdout;
    const body =
      selected.id === RULECHECK_RESULT_ID && stdout
        ? renderRecordedRulecheck(stdout)
        : checkBody(verdict, attempt, selected, view, engineUrl, true);
    const live =
      selected.state === "running" && selected.liveTail
        ? `<div class="check-terminal"><pre class="out whitespace-pre-wrap" data-log="${esc(checkAnchor(attempt.number, selected.id, verdict.itemId))}-live" data-follow tabindex="0" aria-label="Latest check output">${esc(selected.liveTail)}</pre></div>`
        : "";
    output = `<section class="issue-mode-output" aria-labelledby="selected-check-title"><h3 id="selected-check-title">${esc(label(selected))} · Check output</h3>${live ? live + '<p class="issue-meta">Latest runner output. Full log is available after this check finishes.</p>' : body}</section>`;
  }
  return `<section id="issue-closeout" class="issue-line-section" data-closeout-item="${esc(verdict.itemId)}" aria-label="Closeout"><div class="issue-section-heading"><h2>${detailed ? "Verification" : "Checks at a glance"}</h2><span class="issue-meta">${esc(stats || "No checks recorded")}</span></div>${attempts}${rows ? `<div role="list" class="issue-mode-checks">${rows}</div>` : ""}${output}</section>`;
}
