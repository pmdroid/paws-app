import type { IssueDetailResponse, StatusCloseoutAttempt } from "../contract";
import { esc, safeHref } from "./format";
import { viewOnCodeHost } from "./running-code-host";
import { statusGlyph } from "./ui/design-markup";
import { detailGlyph } from "./issue-detail";

type CiRuns = IssueDetailResponse["ciRuns"];
type CiRun = NonNullable<CiRuns>[number];

function ciFailed(run: CiRun): boolean {
  return (
    run.status === "completed" &&
    (run.failedJobs.length > 0 ||
      ["failure", "timed_out", "startup_failure", "action_required"].includes(run.conclusion ?? ""))
  );
}

export function ciFailedWhilePending(runs: CiRuns, attempt?: StatusCloseoutAttempt): boolean {
  return (
    attempt?.checks.some(
      (check) => check.id === "test" && check.kind === "command" && check.state === "pending",
    ) === true && runs?.some((run) => run.head === attempt.headSha && ciFailed(run)) === true
  );
}

const timestamp = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });

function ciTime(run: CiRun): string {
  const running = run.status === "in_progress";
  const at = running ? run.updatedAt : run.completedAt;
  if (!at || !Number.isFinite(Date.parse(at))) return "";
  return `<span>${running ? "Started" : "Completed"} <time datetime="${esc(at)}">${timestamp.format(new Date(at))}</time></span>`;
}

function failedJobs(run: CiRun): string {
  if (!ciFailed(run) || !run.failedJobs.length) return "";
  return `<ul role="list" class="mt-2 space-y-2 pl-6 [overflow-wrap:anywhere]">${run.failedJobs
    .map((job) => {
      const tests = job.tests
        .slice(0, 5)
        .map(
          (test) =>
            `<li class="py-0!">${esc(test.name)}${test.location ? ` <code class="font-mono">${esc(test.location)}</code>` : ""}</li>`,
        )
        .join("");
      return `<li class="py-0!"><strong class="font-medium">${esc(job.name)}</strong>${tests ? `<ul role="list" class="issue-meta pl-3">${tests}</ul>` : ""}</li>`;
    })
    .join("")}</ul>`;
}

export function ciRunsSection(runs: CiRuns): string {
  if (!runs?.length) return "";
  return `<section class="issue-line-section" aria-labelledby="issue-ci-heading">
    <h2 id="issue-ci-heading">CI</h2>
    <ul role="list">${runs
      .map((run) => {
        const failed = ciFailed(run);
        const running = run.status === "in_progress";
        const passed = run.conclusion === "success";
        const status = statusGlyph({
          state: failed ? "needs_human" : running ? "running" : passed ? "merged" : "queued",
          label: failed
            ? "Failed"
            : running
              ? "Running"
              : passed
                ? "Passed"
                : (run.conclusion ?? run.status).replaceAll("_", " "),
        });
        const href = safeHref(run.url);
        return `<li class="border-b border-[var(--g3)] py-2!">
          <div class="issue-meta flex flex-wrap items-center gap-x-3 gap-y-1">
            ${status}
            <span>${run.kind === "candidate" ? "Candidate" : "Pull request"}</span>
            <code class="font-mono" title="${esc(run.head)}">${esc(run.head.slice(0, 7))}</code>
            <span>Attempt ${run.attempt}</span>
            ${ciTime(run)}
            ${href ? `<a class="issue-text-action" href="${esc(href)}">${viewOnCodeHost()}</a>` : ""}
          </div>
          ${failedJobs(run)}
        </li>`;
      })
      .join("")}</ul>
  </section>`;
}

export function ciRunsRail(runs: CiRuns): string {
  if (!runs?.length) return "";
  return `<section class="issue-checks-group" aria-labelledby="issue-ci-heading"><h2 id="issue-ci-heading">CI</h2><div role="list" class="issue-folds">${runs
    .map((run) => {
      const failed = ciFailed(run);
      const running = run.status === "in_progress";
      const passed = run.conclusion === "success";
      const glyph = detailGlyph(
        failed ? "needs_human" : running ? "running" : passed ? "merged" : "queued",
      );
      const state = failed
        ? "Failed"
        : running
          ? "Running"
          : passed
            ? "Passed"
            : (run.conclusion ?? run.status).replaceAll("_", " ");
      const href = safeHref(run.url);
      const jobs =
        failed && run.failedJobs.length
          ? `<details class="ci-failures" id="ci-failures-${esc(String(run.runId))}-${run.attempt}"><summary>${run.failedJobs.length} failed ${run.failedJobs.length === 1 ? "job" : "jobs"}</summary><ul role="list" class="issue-ci-jobs">${run.failedJobs
              .map(
                (job) =>
                  `<li><b>${esc(job.name)}</b>${job.tests
                    .slice(0, 5)
                    .map(
                      (test) =>
                        `<span>${esc(test.name)}${test.location ? ` <code>${esc(test.location)}</code>` : ""}</span>`,
                    )
                    .join("")}</li>`,
              )
              .join("")}</ul></details>`
          : "";
      return `<div class="issue-fold-row" role="listitem" data-ci-run="${failed ? "failed" : running ? "running" : passed ? "passed" : "other"}">${glyph}<span class="issue-fold-label">${run.kind === "candidate" ? "Candidate" : "Pull request"} <code title="${esc(run.head)}">${esc(run.head.slice(0, 7))}</code></span><small>${esc(state)}${run.attempt > 1 ? ` · attempt ${run.attempt}` : ""}</small></div>${href || jobs ? `<div class="issue-fold-note">${jobs}${href ? `<a class="issue-text-action" href="${esc(href)}">${viewOnCodeHost()}</a>` : ""}</div>` : ""}`;
    })
    .join("")}</div></section>`;
}
