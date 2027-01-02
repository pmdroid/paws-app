import { isAt } from "../work-place";
import { checkOutput, runningTestProgress } from "./check-output";
import type {
  IssueDetailResponse,
  StatusAgentCheck,
  StatusCheck,
  StatusEvidence,
  StatusItem,
  StatusPlace,
  StatusVerdict,
} from "../contract";
import { ChevronDown } from "lucide-react";
import { issueIcon } from "./issue-icons";
import { durationLabel, esc, utcClock } from "./format";
import { detailGlyph } from "./issue-detail";
import {
  attemptsOf,
  checkAnchor,
  checkBody,
  checkCommand,
  checkTerminal,
  checkFailed,
  checkKey,
  shownAttempt,
  transcriptHref,
  type CloseoutView,
} from "./closeout";
import { elapsedClock, liveCheckDetails } from "./closeout-activity";
import { RULECHECK_RESULT_ID, RULECHECK_RESULT_LABEL } from "../rulecheck-report";
import { renderRecordedRulecheck } from "./rulecheck-result";
import { evidencePageHref } from "./evidence";
import {
  attemptStale,
  checkProgress,
  failedCheckGuidance,
  keptDecisionsList,
  orderChecks,
  pullRequestRailSection,
  type CheckProgress,
  type CheckProgressKind,
  type KeptDecision,
} from "./issue-progress";
import { ciRunsRail, ciFailedWhilePending } from "./issue-ci";

export interface IssueChecksContext {
  head: string | null;
  evidence: readonly StatusEvidence[];
  decisionHref: string;
  decisions?: readonly KeptDecision[];
  ciRuns?: IssueDetailResponse["ciRuns"];
}

const GLYPHS: Record<CheckProgressKind, Parameters<typeof detailGlyph>[0]> = {
  failed: "needs_human",
  inconclusive: "stopped",
  running: "running",
  pending: "queued",
  passed: "merged",
  skipped: "queued",
};

function label(check: StatusCheck) {
  if (check.kind === "verify") return check.command || check.id;
  if (check.id === "test") return "Tests";
  if (check.id === RULECHECK_RESULT_ID) return RULECHECK_RESULT_LABEL;
  if (check.id === "independent-review") return "Independent review";
  if (check.id === "security-review") return "Security review";
  return check.id;
}

/* Invariant: "2 of 3 passed", or what failed first: "1 failed, 2 passed". Not run never reads as passed. */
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

function checkRow(
  check: StatusCheck,
  progress: CheckProgress,
  open: boolean,
  attributes: string,
  action: string,
  body: string,
  snapshotTime: number,
  finishedAt = check.reusedFromAgentAt,
) {
  const elapsed =
    check.state === "running"
      ? elapsedClock(check, snapshotTime, Date.now())
      : check.state !== "pending" && typeof check.elapsedMs === "number"
        ? durationLabel(check.elapsedMs)
        : "";
  const reused = check.reusedFromAgentAt
    ? '<span class="check-reused">Reused from agent</span>'
    : "";
  const time =
    open && finishedAt
      ? `<time class="check-finished" datetime="${esc(finishedAt)}" title="${esc(finishedAt)}">${utcClock(finishedAt)} UTC</time>`
      : "";
  const broken = progress.kind === "failed" || progress.kind === "inconclusive";
  const detail =
    !open && broken && check.detail && !check.failedTests?.shown.length
      ? `<p class="issue-fold-note">${esc(check.detail.trim().split("\n")[0]?.slice(0, 250) ?? "")}</p>`
      : "";
  const head = `${detailGlyph(GLYPHS[progress.kind])}
    <span class="issue-fold-label"><span class="check-name">${esc(label(check))}</span>${reused}${time}</span>
    <small class="check-status">${esc(progress.label)}</small>
    <small class="check-duration">${elapsed}</small>${issueIcon(ChevronDown)}`;
  return `<details class="issue-fold" role="listitem" ${attributes} data-check-progress="${progress.kind}"${open ? " open" : ""}><summary ${action} data-open="${open}">${head}</summary>${open ? `<div class="issue-fold-body">${body}</div>` : ""}</details>${detail}`;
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
  const wait = verdict.checks.find((check) => check.waiting?.kind === "ci")?.waiting;
  const candidate = wait?.kind === "ci" ? wait.head : null;
  const stale = attemptStale(verdict, attempt, candidate || context.head);
  const all = attempt.checks.map((check) => ({ check, progress: checkProgress(check) }));
  const checks = attempt.checks;
  const active = checks.filter((check) => check.state === "running" || check.state === "pending");
  const failed = checks.filter(checkFailed);
  const ordered = orderChecks(all);
  const selectedKey = `${verdict.itemId}\n${attempt.number}`;
  const chosen = view.issueCheck?.[selectedKey];
  const selected =
    chosen === ""
      ? undefined
      : (checks.find((check) => check.id === chosen) ??
        checks.find(
          (check) => view.open[checkKey(verdict.itemId, attempt.number, check.id)] === true,
        ) ??
        failed[0] ??
        checks.find((check) => check.state === "running" && check.kind !== "review") ??
        active[0]);
  const rows = ordered
    .map(({ check, progress }) => {
      const live = check.state === "running" || check.state === "pending";
      const meta = [
        live ? liveCheckDetails(check, null, Date.now()) : "",
        typeof check.attempt === "number" && check.attempt > 1 ? `attempt ${check.attempt}` : "",
        check.runId
          ? `<a href="${esc(transcriptHref(check.runId, engineUrl))}" target="_blank" rel="noopener">Transcript</a>`
          : "",
      ]
        .filter(Boolean)
        .join(" · ");
      const broken = progress.kind === "failed" || progress.kind === "inconclusive";
      const guidance =
        broken && !stale ? failedCheckGuidance(verdict, check, context.decisionHref) : "";
      const notes = `${meta ? `<p class="issue-fold-note">${meta}</p>` : ""}${guidance ? `<p class="issue-fold-note" data-check-guidance>${esc(guidance)}</p>` : ""}`;
      const id = checkAnchor(attempt.number, check.id, verdict.itemId);
      const open = selected?.id === check.id;
      const output = open
        ? foldOutput(verdict, attempt, check, view, engineUrl, context.evidence)
        : "";
      const body = check.state === "running" && check.liveTail ? output + notes : notes + output;
      const action = `data-action="issue-check-select" data-item="${esc(verdict.itemId)}" data-attempt="${attempt.number}" data-check="${esc(check.id)}"`;
      return checkRow(check, progress, open, `id="${id}"`, action, body, time);
    })
    .join("");
  const current =
    candidate && stale
      ? `<span class="current-ci" role="status">Waiting for CI on <code>${esc(candidate.slice(0, 7))}</code></span>`
      : "";
  const previous = stale
    ? `<span class="previous-revision">Earlier revision${attempt.headSha ? ` <code>${esc(attempt.headSha.slice(0, 7))}</code>` : ""}</span>`
    : "";
  const indicator = `<div class="check-attempt-line">${attemptIndicator(verdict, attempt.number, detailed)}${previous}${current}</div>`;
  const warning = ciFailedWhilePending(context.ciRuns, attempt)
    ? '<p class="issue-fold-note" role="status">CI failed for this commit while tests are pending.</p>'
    : "";
  const list = rows ? `<div role="list" class="issue-folds">${rows}</div>` : "";
  return `<section id="issue-closeout" class="issue-checks-group" data-closeout-item="${esc(verdict.itemId)}" aria-label="Closeout checks">${indicator}${warning}<div id="issue-closeout-body">${list}${keptDecisionsList(context.decisions ?? [])}</div></section>`;
}

function attemptIndicator(verdict: StatusVerdict, current: number, detailed: boolean): string {
  const attempts = attemptsOf(verdict);
  const total = Math.max(verdict.maxAttempts, attempts.at(-1)!.number);
  const attemptLabel = (number: number) => `Attempt ${number} of ${total}`;
  const bars =
    total <= 8
      ? `<span class="attempt-bars" aria-hidden="true">${Array.from(
          { length: total },
          (_, i) =>
            `<span class="${i + 1 === current ? "current" : i + 1 < current ? "past" : "future"}"></span>`,
        ).join("")}</span>`
      : "";
  const selectable = detailed && attempts.length > 1;
  const picker = selectable
    ? `<span class="attempt-picker"><select id="issue-check-attempt" data-check-attempt="${esc(verdict.itemId)}" aria-label="Check attempt">${attempts
        .map(
          ({ number }) =>
            `<option value="${number}"${number === current ? " selected" : ""}>${attemptLabel(number)}</option>`,
        )
        .join("")}</select>${issueIcon(ChevronDown)}</span>`
    : attemptLabel(current);
  const tag = selectable ? "label" : "div";
  return `<${tag} class="issue-attempt">${bars}${picker}</${tag}>`;
}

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
      ? `<div class="check-terminal">${runningTestProgress(check)}${checkOutput(key + "-live", check.liveTail, "Latest check output", true, { command: checkCommand(check) })}</div><p class="issue-fold-note">Full log available when the check finishes.</p>`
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

function agentChecksGroup(checks: readonly StatusAgentCheck[], input: ChecksInput): string {
  if (!checks.length) return "";
  const item = `agent:${input.item.id}`;
  const time = Date.parse(input.snapshot.generatedAt);
  const rows = checks.map((agent) => {
    const { startedAt, finishedAt } = agent;
    const elapsed = Date.parse(finishedAt ?? input.snapshot.generatedAt) - Date.parse(startedAt);
    const check = {
      ...agent,
      kind: "command",
      command: agent.command ?? "",
      elapsedMs: Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null,
    } satisfies StatusCheck;
    return { check, progress: checkProgress(check) };
  });
  const html = orderChecks(rows)
    .map(({ check, progress }) => {
      const { id, state, finishedAt, attempt, detail } = check;
      const key = checkKey(item, attempt, id);
      const open = input.open(key, state !== "passed");
      let body = "";
      if (open) {
        const notes = [
          attempt > 1 && `Attempt ${attempt}`,
          detail && !check.stderr && !check.stdout && esc(detail),
          check.truncated && "Showing the end of the output",
        ]
          .filter(Boolean)
          .join(" · ");
        body =
          (notes ? `<p class="issue-fold-note">${notes}</p>` : "") +
          checkTerminal(item, attempt, check, input.view, {
            inline: true,
            download: false,
            link: false,
          }).terminal;
      }
      return checkRow(
        check,
        progress,
        open,
        `data-agent-check="${state}"`,
        `data-action="section-toggle" data-item="${esc(key)}" data-attempt="${attempt}"`,
        body,
        time,
        finishedAt ?? undefined,
      );
    })
    .join("");
  return `<section id="issue-agent-checks" class="issue-checks-group" aria-labelledby="issue-agent-checks-heading"><h2 id="issue-agent-checks-heading">Agent checks <small data-check-count>${esc(passCount(rows.map(({ progress }) => progress.kind)))}</small></h2><div role="list" class="issue-folds">${html}</div></section>`;
}

interface ChecksInput {
  snapshot: Pick<IssueDetailResponse, "agentChecks" | "ciRuns" | "generatedAt">;
  item: StatusPlace & Pick<StatusItem, "id" | "pr" | "branch">;
  verdict: StatusVerdict | undefined;
  view: CloseoutView;
  engineUrl: string | null;
  detailed: boolean;
  context: IssueChecksContext;
  open: (key: string, fallback: boolean) => boolean;
}

export function issueChecks(input: ChecksInput) {
  const { snapshot, item, verdict, detailed } = input;
  const attempt = verdict && shownAttempt(verdict, input.view);
  const remaining = (snapshot.agentChecks ?? []).filter(
    (agent) =>
      agent.state !== "passed" ||
      !agent.finishedAt ||
      !attempt?.checks.some(
        (check) =>
          check.state === "passed" &&
          check.id === agent.id &&
          check.reusedFromAgentAt === agent.finishedAt,
      ),
  );
  const agent = detailed ? agentChecksGroup(remaining, input) : "";
  const closeout = verdict
    ? issueViewChecks(verdict, input.view, input.engineUrl, snapshot.generatedAt, detailed, {
        ...input.context,
        ciRuns: snapshot.ciRuns,
      })
    : "";
  const group = (html: string) => (html ? `<div class="issue-checks">${html}</div>` : "");
  const pending =
    !agent && !closeout && isAt(item, "agent", "interrupted", "closeout", "answer")
      ? `<section id="issue-closeout" class="issue-checks-group" aria-label="Closeout checks"><div id="issue-closeout-body"><p class="issue-fold-note">No Closeout checks have been reported yet.</p></div></section>`
      : "";
  return {
    main: group(closeout || pending),
    agent: group(agent),
    remaining,
    rail: detailed
      ? group(`${pullRequestRailSection(item, verdict)}${ciRunsRail(snapshot.ciRuns)}`)
      : "",
  };
}
