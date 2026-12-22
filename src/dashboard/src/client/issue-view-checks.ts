import type {
  IssueDetailResponse,
  StatusAgentCheck,
  StatusCheck,
  StatusEvidence,
  StatusItem,
  StatusVerdict,
} from "../contract";
import { durationLabel, esc, utcClock } from "./format";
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
  keptDecisionsList,
  mergeRailSection,
  orderChecks,
  pullRequestRailSection,
  type CheckProgressKind,
  type KeptDecision,
  type ProgressStep,
} from "./issue-progress";
import { ciRunsRail } from "./issue-ci";

/** What the issue page knows beyond the verdict: the head Paws checks now, evidence, decision. */
export interface IssueChecksContext {
  head: string | null;
  evidence: readonly StatusEvidence[];
  decisionHref: string;
  /**
   * `checks` heads the group "Checks" with a pass count. `closeout` follows the agent's own
   * checks: "Verification" while Closeout runs or fails, "Closeout" and the commit once accepted.
   */
  group?: "checks" | "closeout";
  /** Decisions a person made for the shown revision, listed under the group. */
  decisions?: readonly KeptDecision[];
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

/** "2 of 3 passed", or what failed first: "1 failed, 2 passed". Not run never reads as passed. */
export function passCount(kinds: readonly CheckProgressKind[]): string {
  if (!kinds.length) return "No checks recorded";
  const count = (kind: CheckProgressKind) => kinds.filter((entry) => entry === kind).length;
  const passed = count("passed");
  const broken = (
    [
      ["failed", "failed"],
      ["inconclusive", "inconclusive"],
    ] as const
  )
    .map(([kind, word]) => (count(kind) ? `${count(kind)} ${word}` : ""))
    .filter(Boolean);
  return broken.length
    ? `${broken.join(", ")}, ${passed} passed`
    : `${passed} of ${kinds.length} passed`;
}

function summary(glyph: string, text: string, end: string): string {
  return `${glyph}<span class="issue-fold-label">${esc(text)}</span><small>${end}</small>`;
}

/**
 * The shown Closeout attempt's checks as rail folds: each check's state and time, with the open
 * check's latest output inline. Simple keeps only what fails or still runs, without output.
 */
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
  const selectedKey = `${verdict.itemId}\n${attempt.number}`;
  const chosen = view.issueCheck?.[selectedKey];
  const selected =
    !detailed || chosen === ""
      ? undefined
      : (checks.find((check) => check.id === chosen) ??
        checks.find(
          (check) => view.open[checkKey(verdict.itemId, attempt.number, check.id)] === true,
        ) ??
        failed[0] ??
        checks.find((check) => check.state === "running" && check.kind !== "review") ??
        active[0]);
  const rows = visible
    .map(({ check, progress }) => {
      const live = check.state === "running" || check.state === "pending";
      const meta = [
        live ? liveCheckDetails(check, time, Date.now()) : "",
        typeof check.attempt === "number" && check.attempt > 1 ? `attempt ${check.attempt}` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      const end = esc(
        !live && typeof check.elapsedMs === "number"
          ? `${progress.label} · ${durationLabel(check.elapsedMs)}`
          : progress.label,
      );
      const broken = progress.kind === "failed" || progress.kind === "inconclusive";
      const detail =
        broken && check.detail
          ? `<p class="issue-fold-note">${esc(check.detail.trim().split("\n")[0]?.slice(0, 250) ?? "")}</p>`
          : "";
      const guidance = broken
        ? failedCheckGuidance(verdict, check, context.decisionHref)
        : progress.kind === "stale"
          ? `Ran on ${attempt.headSha?.slice(0, 7) ?? "an older revision"}; the current revision is checked again.`
          : "";
      const notes = (lead: string) =>
        `${lead}${meta ? `<p class="issue-fold-note">${meta}</p>` : ""}${guidance ? `<p class="issue-fold-note" data-check-guidance>${esc(guidance)}</p>` : ""}`;
      const head = summary(detailGlyph(GLYPHS[progress.kind]), label(check), end);
      const id = checkAnchor(attempt.number, check.id, verdict.itemId);
      if (!detailed)
        return `<div class="issue-fold-row" role="listitem" data-check-progress="${progress.kind}">${head}</div>${notes(detail)}`;
      const open = selected?.id === check.id;
      return `<details class="issue-fold" role="listitem" id="${id}" data-check-progress="${progress.kind}"${open ? " open" : ""}><summary data-action="issue-check-select" data-item="${esc(verdict.itemId)}" data-attempt="${attempt.number}" data-check="${esc(check.id)}" data-open="${open}">${head}</summary>${open ? `<div class="issue-fold-body">${notes("")}${foldOutput(verdict, attempt, check, view, engineUrl, context.evidence)}</div>` : ""}</details>${open ? "" : detail}`;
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
  // Simple lists only what fails or still runs: with nothing to list, the group is left out.
  if (!detailed && !rows) return "";
  const closeout = context.group === "closeout";
  const accepted = attempt.decision === "accepted" && !stale;
  const heading = closeout
    ? accepted
      ? `Closeout${attempt.headSha ? ` <small><code>${esc(attempt.headSha.slice(0, 7))}</code></small>` : ""}`
      : "Verification"
    : `Checks <small data-check-count>${esc(passCount(all.map(({ progress }) => progress.kind)))}</small>`;
  return `<section id="issue-closeout" class="issue-checks-group" data-closeout-item="${esc(verdict.itemId)}" aria-labelledby="issue-closeout-heading"><h2 id="issue-closeout-heading">${heading}</h2>${attempts}${rows ? `<div role="list" class="issue-folds">${rows}</div>` : ""}${keptDecisionsList(context.decisions ?? [])}</section>`;
}

/** The open check's output: its live tail while it runs, else its recorded log. */
function foldOutput(
  verdict: StatusVerdict,
  attempt: ReturnType<typeof shownAttempt>,
  check: StatusCheck,
  view: CloseoutView,
  engineUrl: string | null,
  evidence: readonly StatusEvidence[],
): string {
  const key = checkKey(verdict.itemId, attempt.number, check.id);
  const log = view.logs?.[key];
  const stdout = log?.status === "loaded" ? log.stdout : check.stdout;
  const live =
    check.state === "running" && check.liveTail
      ? `<pre data-log="${esc(checkAnchor(attempt.number, check.id, verdict.itemId))}-live" data-follow tabindex="0" aria-label="Latest check output">${esc(check.liveTail)}</pre><p class="issue-fold-note">Latest runner output. Full log is available after this check finishes.</p>`
      : "";
  const body =
    live ||
    (check.id === RULECHECK_RESULT_ID && stdout
      ? renderRecordedRulecheck(stdout)
      : checkBody(verdict, attempt, check, view, engineUrl, true));
  const scoped = evidence.filter(
    (entry) =>
      entry.checkId === check.id &&
      entry.attempt === attempt.number &&
      (!attempt.headSha || entry.headCommit.startsWith(attempt.headSha.slice(0, 7))),
  );
  const links = scoped.length
    ? `<p class="issue-fold-note" data-check-evidence>Evidence for this check: ${scoped
        .map(
          (entry) => `<a href="${esc(evidencePageHref(entry.id))}">${esc(entry.displayName)}</a>`,
        )
        .join(" ")}</p>`
    : "";
  return `${body}${links}`;
}

const AGENT_GLYPHS: Record<StatusAgentCheck["state"], Parameters<typeof detailGlyph>[0]> = {
  running: "running",
  passed: "merged",
  failed: "needs_human",
};

const AGENT_LABELS: Record<StatusAgentCheck["state"], string> = {
  running: "Running",
  passed: "Passed",
  failed: "Failed",
};

/** The fold key that keeps an agent check open across refreshes. */
export function agentCheckKey(check: Pick<StatusAgentCheck, "id" | "attempt">): string {
  return `agent-check:${check.id}:${check.attempt}`;
}

/** The checks the agent ran in its own turn, as rail folds with their recorded result. */
export function agentChecksGroup(
  checks: readonly StatusAgentCheck[],
  generatedAt: string,
  open: (key: string, fallback: boolean) => boolean,
): string {
  if (!checks.length) return "";
  const kinds = checks.map((check): CheckProgressKind =>
    check.state === "passed" ? "passed" : check.state === "failed" ? "failed" : "running",
  );
  const rows = checks
    .map((check) => {
      const key = agentCheckKey(check);
      const shown = open(key, check.state !== "passed");
      const end = Date.parse(check.finishedAt ?? generatedAt) - Date.parse(check.startedAt);
      const time = Number.isFinite(end) && end >= 0 ? ` · ${durationLabel(end)}` : "";
      const span = `${utcClock(check.startedAt)}${check.finishedAt ? ` – ${utcClock(check.finishedAt)}` : ""} UTC`;
      const lines = [
        check.attempt > 1 ? `${span}   Attempt ${check.attempt}` : span,
        check.detail ?? (check.state === "running" ? "Still running." : "No output recorded."),
      ];
      return `<details class="issue-fold" role="listitem" data-agent-check="${check.state}"${shown ? " open" : ""}><summary data-action="section-toggle" data-item="${esc(key)}" data-attempt="1" data-open="${shown}">${summary(detailGlyph(AGENT_GLYPHS[check.state]), check.id, esc(`${AGENT_LABELS[check.state]}${time}`))}</summary>${shown ? `<pre>${esc(lines.join("\n"))}</pre>` : ""}</details>`;
    })
    .join("");
  return `<section id="issue-agent-checks" class="issue-checks-group" aria-labelledby="issue-agent-checks-heading"><h2 id="issue-agent-checks-heading">Checks <small data-check-count>${esc(passCount(kinds))}</small></h2><div role="list" class="issue-folds">${rows}</div></section>`;
}

export interface RailChecksInput {
  snapshot: Pick<IssueDetailResponse, "agentChecks" | "ciRuns" | "generatedAt">;
  item: Pick<StatusItem, "id" | "pr" | "branch" | "state">;
  verdict: StatusVerdict | undefined;
  view: CloseoutView;
  engineUrl: string | null;
  detailed: boolean;
  context: IssueChecksContext;
  steps: readonly ProgressStep[];
  /** Whether a fold the person can toggle is open, from the page's saved view. */
  open: (key: string, fallback: boolean) => boolean;
}

/**
 * The issue page rail's checks, in the mock's order: the agent's own checks, Closeout, the
 * merge, the pull request and GitHub CI. Simple shows only checks that fail or still run.
 */
export function issueRailChecks(input: RailChecksInput): string {
  const { snapshot, item, verdict, detailed } = input;
  const agent = detailed
    ? agentChecksGroup(snapshot.agentChecks ?? [], snapshot.generatedAt, input.open)
    : "";
  const closeout = verdict
    ? issueViewChecks(verdict, input.view, input.engineUrl, snapshot.generatedAt, detailed, {
        ...input.context,
        group: agent ? "closeout" : "checks",
      })
    : "";
  if (!detailed) return closeout ? `<div class="issue-checks">${closeout}</div>` : "";
  const settled = item.state === "merged" || item.state === "completed";
  const blocked =
    !settled &&
    verdict !== undefined &&
    ["rejected", "blocked", "exhausted"].includes(verdict.decision);
  const merge = mergeRailSection(input.steps, {
    itemId: item.id,
    blocked,
    open: (key) => input.open(key, true),
  });
  const rail = `${agent}${closeout}${merge}${pullRequestRailSection(item, verdict)}${ciRunsRail(snapshot.ciRuns)}`;
  return rail ? `<div class="issue-checks">${rail}</div>` : "";
}
