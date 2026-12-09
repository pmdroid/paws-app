import type { StatusCiCheck, StatusCiRound, StatusCiWait } from "../contract";
import { esc, safeHref, utcClock } from "./format";

const CHECK_STATES = {
  passed: ["✓", "Passed"],
  failed: ["✕", "Failed"],
  running: ["•", "Running"],
  queued: ["…", "Queued"],
  skipped: ["–", "Skipped"],
} as const;

export function ciMinutes(startedAt: string, generatedAt: string): number {
  return Math.max(0, Math.floor((Date.parse(generatedAt) - Date.parse(startedAt)) / 60_000));
}

function checkMark(state: keyof typeof CHECK_STATES): string {
  return `<span class="github-ci-mark" data-check-state="${state}" aria-hidden="true">${CHECK_STATES[state][0]}</span>`;
}

function ciRow(check: StatusCiCheck, now: string, required?: boolean): string {
  const runningSince = check.state === "running" ? check.startedAt : null;
  const state = check.state === "running" && !runningSince ? "queued" : check.state;
  const label =
    CHECK_STATES[state][1] + (runningSince ? ` · ${ciMinutes(runningSince, now)} min` : "");
  const href = check.url ? safeHref(check.url) : null;
  return `<div class="github-ci-row" data-check-state="${state}">${checkMark(state)}
    <code class="github-ci-name">${esc(check.name)}</code>
    <span class="issue-meta">${required === undefined ? "" : required ? "required" : "optional"}</span>
    <span>${label}</span>
    <span>${href ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">Details</a>` : ""}</span>
  </div>`;
}

function ciHeading(head: string | null, subtitle: string, time = ""): string {
  return `<header class="github-ci-heading">
    <div><h2 id="github-ci-heading">GitHub CI${head ? ` on <code>${esc(head.slice(0, 7))}</code>` : ""}</h2><p>${subtitle}</p></div>
    ${time ? `<span class="issue-meta">Started ${time} UTC</span>` : ""}
  </header>`;
}

export function waitingCiPanel(wait: StatusCiWait, now: string): string {
  return `<section class="github-ci" aria-labelledby="github-ci-heading">
    ${ciHeading(wait.head, "Closeout accepted this head. Paws merges once the required checks pass.", wait.startedAt ? utcClock(wait.startedAt) : "")}
    ${wait.checks.map((check) => ciRow(check, now, check.required)).join("")}
    <footer class="github-ci-footer">
      <p><strong>If a required check fails,</strong> Paws sends the item back to the agent with the failing log.</p>
      <p><strong>If main moves,</strong> Paws rebases and CI starts again on the new head; Closeout's acceptance carries over.</p>
    </footer>
  </section>`;
}

export function failedCiPanel(round: StatusCiRound, failed: StatusCiCheck[], now: string): string {
  const passed = round.checks.filter((check) => check.state === "passed");
  const subject =
    failed.length === 1 ? "A required check failed." : `${failed.length} required checks failed.`;
  return `<section class="github-ci" aria-labelledby="github-ci-heading">
    ${ciHeading(round.head, `${subject} Paws sent the item back to the agent ${failed.some((check) => check.logTail) ? "with the failing log " : ""}at ${utcClock(round.recordedAt)} UTC.`)}
    ${failed.map((check) => ciRow(check, now, true) + (check.logTail ? `<div class="github-ci-log"><p class="issue-meta">Log excerpt sent to the agent</p><pre>${esc(check.logTail)}</pre></div>` : "")).join("")}
    ${
      passed.length
        ? `<details class="github-ci-passed" id="github-ci-passed-${round.round}">
      <summary>${checkMark("passed")}<span>${passed.length} other ${passed.length === 1 ? "check" : "checks"} passed</span><span class="github-ci-show">Show all</span><span class="github-ci-hide">Show fewer</span></summary>
      ${passed.map((check) => ciRow(check, now)).join("")}
    </details>`
        : ""
    }
  </section>`;
}
