import type {
  IssueDetailResponse,
  PullState,
  StatusFollowUp,
  StatusItem,
  StatusPullCi,
  StatusPullRequest,
  StatusPullSize,
  StepState,
} from "../contract";
import { clock24, esc, itemLabel, mergeQueueLine, safeHref, statePill } from "./format";
import { ciWaitLine } from "./closeout-activity";
import { detailGlyph, detailLine } from "./issue-detail";
import { routeHref } from "./route";

const NOT_HANDED = "In Linear, not handed to Paws";

/**
 * `pull: false` leaves out the pull request and its queue lines, for the issue page that shows
 * the outcome block and the rail's Pull request group instead.
 */
export function resultsSection(
  snapshot: IssueDetailResponse,
  item: StatusItem,
  options: { pull: boolean } = { pull: true },
): string {
  const followUps = followUpsCard(snapshot.followUps);
  if (!options.pull)
    return followUps ? `<div class="issue-results" aria-label="Results">${followUps}</div>` : "";
  const steps = mergeSteps(snapshot, item);
  const pull = pullRequestCard(snapshot, item, steps);
  const below = (item.pr ? "" : steps) + mergeQueueNotice(item) + githubQueueNotice(item);
  if (!pull && !followUps && !below) return "";
  return `<div class="issue-results" aria-label="Results">${pull}${followUps}${below}</div>`;
}

function pullState(snapshot: IssueDetailResponse, item: StatusItem): PullState {
  if (item.pr?.state) return item.pr.state;
  const outcome = snapshot.mergeHistory.findLast((candidate) => candidate.itemId === item.id);
  return item.state === "merged" || outcome?.outcome === "merged" ? "merged" : "open";
}

function pullPill(state: PullState): string {
  return statePill(state, state);
}

function pullRequestCard(snapshot: IssueDetailResponse, item: StatusItem, steps: string): string {
  if (!item.pr) return "";
  const state = pullState(snapshot, item);
  const ci = issueCi(snapshot, item);
  const size = item.pr.size ? sizeLine(item.pr.size) : "";
  const outcome = mergedAs(item.pr, state) || mergeLine(snapshot, item, state);
  const title = esc(item.pr.title ?? item.title);
  const href = safeHref(item.pr.url);
  const link = href
    ? `<a class="issue-pr-title" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${title}</a>`
    : title;
  return `<section class="issue-line-section" aria-labelledby="results-pull" data-result-pull data-pull-state="${state}">
    <div class="issue-section-heading"><h2 id="results-pull">Pull request</h2><span class="lin-id">#${item.pr.number}</span>${ci && href ? `<a class="issue-text-action" href="${esc(href.replace(/\/$/, "") + "/checks")}" target="_blank" rel="noopener noreferrer">View CI</a>` : ""}</div>
    <div class="issue-lines">${detailLine(`${detailGlyph(state === "merged" ? "merged" : "running")}<span>${link} <span class="issue-meta">· ${esc(snapshot.project.repo)}</span></span><span class="issue-line-end" data-result-ci>${state === "open" ? "Open" : state === "merged" ? "Merged" : "Closed"}${ci ? ` · ${esc(ci)}` : ""}</span>`)}
    ${size || outcome ? detailLine(`<span></span><div>${size ? `<p class="issue-meta" data-result-size>${esc(size)}</p>` : ""}${outcome}</div>`) : ""}
    ${steps}</div></section>`;
}

function issueCi(snapshot: IssueDetailResponse, item: StatusItem): string {
  const entry = snapshot.mergeQueue.find((candidate) => candidate.itemId === item.id);
  if (entry?.ciWait) {
    const { passed, total } = entry.ciWait;
    return total ? `CI ${passed} of ${total}` : "CI running";
  }
  if (entry?.waitingFor === "ci" && (!item.pr?.ci || item.pr.ci.state === "pending"))
    return "CI running";
  if (item.pr?.ci) return pullCiLine(item.pr.ci);
  if (pullState(snapshot, item) !== "open") return "";
  const round = snapshot.ciRounds.findLast((candidate) => candidate.itemId === item.id);
  return round ? `CI failed on ${round.head.slice(0, 7)}` : "";
}

function pullCiLine(ci: StatusPullCi): string {
  if (ci.state === "passed") return "CI passed";
  if (ci.state === "pending") return "CI running";
  return ci.failed.length ? `CI failed: ${ci.failed.join(", ")}` : "CI failed";
}

function sizeLine(size: StatusPullSize): string {
  return `+${size.additions} −${size.deletions} in ${size.files} ${size.files === 1 ? "file" : "files"}`;
}

function mergedAs(pr: StatusPullRequest, state: PullState): string {
  if (state !== "merged" || !pr.mergeSha) return "";
  const short = esc(pr.mergeSha.slice(0, 7));
  const repo = /^(https:\/\/[^\s]+)\/pull\/\d+/.exec(pr.url)?.[1];
  const href = repo ? safeHref(`${repo}/commit/${pr.mergeSha}`) : null;
  const sha = href
    ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer"><code>${short}</code></a>`
    : `<code>${short}</code>`;
  return `<p class="text-sm" data-result-merge>Merged as ${sha}</p>`;
}

function mergeLine(snapshot: IssueDetailResponse, item: StatusItem, state: PullState): string {
  const outcome = snapshot.mergeHistory.findLast((candidate) => candidate.itemId === item.id);
  const line =
    item.state === "merged"
      ? "Merged."
      : outcome?.outcome === "merged"
        ? `Merged at ${clock24(outcome.at)}.`
        : outcome?.outcome === "back_with_agent" && item.state !== "merge_queue"
          ? `Back with the agent after ${outcome.reason === "conflict" ? "a branch update conflicted" : "CI failed"}.`
          : item.state === "merge_queue"
            ? ""
            : item.mergeQueue?.rechecking
              ? "Re-checking, keeps its place in the merge queue."
              : state === "open"
                ? "Not in the merge queue yet."
                : "";
  return line ? `<p class="text-sm" data-result-merge>${esc(line)}</p>` : "";
}

const STEP_MARKS = {
  done: ["merged", "Done"],
  run: ["running", "Running"],
  wait: ["queued", "Waiting"],
} as const satisfies Record<StepState, readonly [string, string]>;

function mergeSteps(snapshot: IssueDetailResponse, item: StatusItem): string {
  const entry = snapshot.mergeQueue.find((candidate) => candidate.itemId === item.id);
  if (!entry) return "";
  const waiting = entry.waiting ? `<p class="issue-meta">${ciWaitLine(entry.waiting)}</p>` : "";
  if (!entry.steps.length) return waiting;
  return `<div class="merge-steps" role="list" aria-label="Merge steps">${entry.steps
    .map((step) => {
      const [glyph, label] = STEP_MARKS[step.state];
      return detailLine(
        `${detailGlyph(glyph)}<span>${esc(step.name)}${step.detail ? ` <span class="issue-meta">${esc(step.detail)}</span>` : ""}</span><span class="issue-line-end">${label}</span>`,
        ' role="listitem"',
      );
    })
    .join("")}</div>${waiting}`;
}

function mergeQueueNotice(item: StatusItem): string {
  const queue =
    item.state === "merge_queue" || (item.state === "verifying" && item.mergeQueue?.rechecking)
      ? item.mergeQueue
      : undefined;
  if (!queue) return "";
  const detail = queue.rechecking
    ? "Re-checking, keeps its place. Closeout runs again on this pull request; the ready ones behind it merge meanwhile, and it merges next once Closeout accepts it."
    : queue.position === 1 || queue.ahead === null
      ? "This pull request moves now: Paws updates its branch onto main if main moved, waits for CI on that commit, and merges it."
      : `${queue.ahead} merges first. When this one's turn comes, Paws updates its branch onto main if main moved and waits for CI.`;
  return `<section class="closeout-result queue-notice" aria-labelledby="merge-queue-${esc(item.id)}"><span class="result-icon" aria-hidden="true">${queue.position}</span><div><h3 id="merge-queue-${esc(item.id)}">${esc(mergeQueueLine(queue))}</h3><p>${esc(detail)}</p></div></section>`;
}

function githubQueueNotice(item: StatusItem): string {
  if (item.state !== "merge_queue" || !item.githubQueue) return "";
  const queue = item.githubQueue;
  return `<section class="closeout-result queue-notice" aria-labelledby="github-queue-${esc(item.id)}"><span class="result-icon" aria-hidden="true">${queue.position ?? "–"}</span><div><h3 id="github-queue-${esc(item.id)}">${esc(queue.line)}</h3><p>GitHub updates, batches and tests this pull request with the others in its merge queue. Paws does not rebase it or run Closeout again.</p></div></section>`;
}

function followUpsCard(followUps: readonly StatusFollowUp[]): string {
  if (!followUps.length) return "";
  return `<section class="results-card" aria-labelledby="results-follow-ups" data-result-follow-ups>
    <h3 id="results-follow-ups" class="text-sm font-semibold text-muted-foreground">Follow-up work</h3>
    <ul class="flex flex-col gap-2" role="list">${followUps.map(followUpRow).join("")}</ul>
  </section>`;
}

/** Start or Dismiss for follow-up work Paws keeps and nobody has started yet. */
function followUpChoice(proposed: { itemId: string; version: number }): string {
  const data = `data-follow-up-item="${esc(proposed.itemId)}" data-follow-up-version="${proposed.version}"`;
  return `<span class="muted">Not started</span><span class="row"><button class="btn sm" type="button" data-action="follow-up-start" ${data}>Start</button><button class="btn sm ghost" type="button" data-action="follow-up-dismiss" ${data}>Dismiss</button></span>`;
}

function followUpRow(entry: StatusFollowUp): string {
  const id = `<span class="lin-id">${esc(entry.identifier)}</span>`;
  if (entry.title === undefined) return `<li class="min-w-0" data-follow-up>${id}</li>`;
  const linear = entry.url ? safeHref(entry.url) : null;
  const href = entry.path
    ? routeHref({ view: "issues", id: entry.identifier })
    : linear
      ? esc(linear)
      : null;
  const external = entry.path ? "" : ' target="_blank" rel="noopener noreferrer"';
  const label = `${id} ${esc(entry.title)}`;
  const link = href ? `<a href="${href}"${external}>${label}</a>` : label;
  if (entry.proposed)
    return `<li class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 [overflow-wrap:anywhere]" data-follow-up data-follow-up-proposed>${link}${followUpChoice(entry.proposed)}</li>`;
  const state = entry.dismissed
    ? `<span class="muted">Dismissed</span>`
    : entry.state
      ? statePill(entry.state, itemLabel(entry.state))
      : `<span class="muted">${entry.started ? "Handed to Paws" : NOT_HANDED}</span>`;
  const pullUrl = entry.pull ? safeHref(entry.pull.url) : null;
  const pull =
    entry.pull && pullUrl
      ? `<a href="${esc(pullUrl)}" target="_blank" rel="noopener noreferrer" data-follow-up-pull><span class="lin-id">#${entry.pull.number}</span></a>${pullPill(entry.pull.state)}${entry.pull.ci ? `<span class="text-sm text-muted-foreground" data-follow-up-ci>${esc(pullCiLine(entry.pull.ci))}</span>` : ""}`
      : "";
  return `<li class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 [overflow-wrap:anywhere]" data-follow-up>${link}${state}${pull}</li>`;
}
