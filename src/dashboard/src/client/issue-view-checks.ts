import type { StatusCheck, StatusEvidence, StatusVerdict } from "../contract";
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
import { evidencePageHref } from "./evidence";
import {
  attemptStale,
  checkProgress,
  failedCheckGuidance,
  orderChecks,
  type CheckProgressKind,
} from "./issue-progress";

/** What the issue page knows beyond the verdict: the head Paws checks now, evidence, decision. */
export interface IssueChecksContext {
  head: string | null;
  evidence: readonly StatusEvidence[];
  decisionHref: string;
}

const GLYPHS: Record<CheckProgressKind, Parameters<typeof detailGlyph>[0]> = {
  failed: "needs_human",
  inconclusive: "stopped",
  running: "running",
  pending: "queued",
  stale: "queued",
  passed: "merged",
  skipped: "queued",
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
  context: IssueChecksContext = { head: null, evidence: [], decisionHref: "" },
): string {
  const attempt = shownAttempt(verdict, view);
  const time = Date.parse(generatedAt);
  const stale = attemptStale(verdict, attempt, context.head);
  const all = attempt.checks.map((check) => ({ check, progress: checkProgress(check, stale) }));
  const checks = attempt.checks;
  const count = (kind: CheckProgressKind) => all.filter((row) => row.progress.kind === kind).length;
  const active = checks.filter((check) => check.state === "running" || check.state === "pending");
  const failed = checks.filter(checkFailed);
  const ordered = orderChecks(all);
  const visible = detailed
    ? ordered
    : ordered.filter(
        ({ check, progress }) =>
          ["failed", "inconclusive", "running", "pending"].includes(progress.kind) ||
          checkFailed(check),
      );
  const stats = (
    [
      ["failed", "failed"],
      ["inconclusive", "inconclusive"],
      ["running", "running"],
      ["pending", "pending"],
      ["stale", "stale"],
      ["passed", "passed"],
      ["skipped", "skipped"],
    ] as const
  )
    .map(([kind, word]) => (count(kind) ? `${count(kind)} ${word}` : ""))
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
    .map(({ check, progress }) => {
      const glyph = GLYPHS[progress.kind];
      const meta = [
        check.state === "running" || check.state === "pending"
          ? liveCheckDetails(check, time, Date.now())
          : typeof check.elapsedMs === "number"
            ? durationLabel(check.elapsedMs)
            : "",
        typeof check.attempt === "number" && check.attempt > 1 ? `attempt ${check.attempt}` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      const broken = progress.kind === "failed" || progress.kind === "inconclusive";
      const detail =
        broken && check.detail
          ? `<p class="issue-meta">${esc(check.detail.trim().split("\n")[0]?.slice(0, 250) ?? "")}</p>`
          : "";
      const guidance = broken
        ? failedCheckGuidance(verdict, check, context.decisionHref)
        : progress.kind === "stale"
          ? `Ran on ${attempt.headSha?.slice(0, 7) ?? "an older revision"}; the current revision is checked again.`
          : "";
      const id = checkAnchor(attempt.number, check.id, verdict.itemId);
      return `<div class="issue-line issue-mode-check-row" role="listitem" data-check-progress="${progress.kind}">${detailGlyph(glyph)}<div><strong>${esc(label(check))}</strong>${detail}${meta ? `<p class="issue-meta">${meta}</p>` : ""}${guidance ? `<p class="issue-meta" data-check-guidance>${esc(guidance)}</p>` : ""}</div><span class="issue-meta">${esc(progress.label)}</span>${detailed ? `<button type="button" class="closeout-chip" id="${id}" data-action="issue-check-select" data-item="${esc(verdict.itemId)}" data-attempt="${attempt.number}" data-check="${esc(check.id)}" aria-pressed="${selected?.id === check.id}">View check</button>` : ""}</div>`;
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
    const scoped = context.evidence.filter(
      (entry) =>
        entry.checkId === selected.id &&
        entry.attempt === attempt.number &&
        (!attempt.headSha || entry.headCommit.startsWith(attempt.headSha.slice(0, 7))),
    );
    const evidence = scoped.length
      ? `<p class="issue-meta row wrap" data-check-evidence>Evidence for this check: ${scoped
          .map(
            (entry) => `<a href="${esc(evidencePageHref(entry.id))}">${esc(entry.displayName)}</a>`,
          )
          .join("")}</p>`
      : "";
    output = `<section class="issue-mode-output" aria-labelledby="selected-check-title"><h3 id="selected-check-title">${esc(label(selected))} · Check output${attempt.headSha ? ` · <code>${esc(attempt.headSha.slice(0, 7))}</code>` : ""}</h3>${live ? live + '<p class="issue-meta">Latest runner output. Full log is available after this check finishes.</p>' : body}${evidence}</section>`;
  }
  return `<section id="issue-closeout" class="issue-line-section" data-closeout-item="${esc(verdict.itemId)}" aria-label="Closeout"><div class="issue-section-heading"><h2>${detailed ? "Verification" : "Checks at a glance"}</h2><span class="issue-meta">${esc(stats || "No checks recorded")}</span></div>${attempts}${rows ? `<div role="list" class="issue-mode-checks">${rows}</div>` : ""}${output}</section>`;
}
