import { isAt } from "../work-place";
import type {
  IssueDetailResponse,
  PullState,
  StatusFollowUp,
  StatusItem,
  StatusPullCi,
  StatusPullRequest,
  StatusPullSize,
} from "../contract";
import { esc, safeHref, statePill } from "./format";
import { codeHostLabel } from "./running-code-host";
import { ciWaitLine } from "./closeout-activity";
import { detailGlyph, detailLine } from "./issue-detail";
import { flowHref, waitText } from "./issue-flow";
import { MEANING, MERGE_STEP, statusLine } from "./meaning";
import { routeHref } from "./route";
import { statusGlyph } from "./ui/design-markup";

const NOT_HANDED = "Not handed to Paws";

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
  const below = (item.pr ? "" : steps) + githubQueueNotice(item);
  if (!pull && !followUps && !below) return "";
  return `<div class="issue-results" aria-label="Results">${pull}${followUps}${below}</div>`;
}

function pullState(snapshot: IssueDetailResponse, item: StatusItem): PullState {
  if (item.pr?.state) return item.pr.state;
  const outcome = snapshot.mergeHistory.findLast((candidate) => candidate.itemId === item.id);
  return isAt(item, "merged") || outcome?.outcome === "merged" ? "merged" : "open";
}

function pullPill(state: PullState): string {
  return statePill(state, state);
}

function pullRequestCard(snapshot: IssueDetailResponse, item: StatusItem, steps: string): string {
  if (!item.pr) return "";
  const state = pullState(snapshot, item);
  const ci = issueCi(snapshot, item);
  const size = item.pr.size ? sizeLine(item.pr.size) : "";
  const outcome = mergedAs(item.pr, state);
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
  const href = pr.mergeUrl ? safeHref(pr.mergeUrl) : null;
  const sha = href
    ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer"><code>${short}</code></a>`
    : `<code>${short}</code>`;
  return `<p class="text-sm" data-result-merge>Merged as ${sha}</p>`;
}

function mergeSteps(snapshot: IssueDetailResponse, item: StatusItem): string {
  const entry = snapshot.mergeQueue.find((candidate) => candidate.itemId === item.id);
  if (!entry) return "";
  const waiting = entry.waiting ? `<p class="issue-meta">${ciWaitLine(entry.waiting)}</p>` : "";
  if (!entry.steps.length) return waiting;
  return `<div class="merge-steps" role="list" aria-label="Merge steps">${entry.steps
    .map((step) => {
      const means = MERGE_STEP[step.state];
      return detailLine(
        `${detailGlyph(means)}<span>${esc(step.name)}${step.detail ? ` <span class="issue-meta">${esc(step.detail)}</span>` : ""}</span><span class="issue-line-end">${MEANING[means].label}</span>`,
        ' role="listitem"',
      );
    })
    .join("")}</div>${waiting}`;
}

function githubQueueNotice(item: StatusItem): string {
  if (!isAt(item, "delivery") || !item.githubQueue) return "";
  const queue = item.githubQueue;
  return `<section class="closeout-result queue-notice" aria-labelledby="github-queue-${esc(item.id)}"><span class="result-icon" aria-hidden="true">${queue.position ?? "–"}</span><div><h3 id="github-queue-${esc(item.id)}">${esc(queue.line)}</h3><p>${esc(codeHostLabel() ?? "The code host")} updates, batches and tests this pull request with the others in its merge queue. Paws does not rebase it or run Closeout again.</p></div></section>`;
}

function followUpsCard(followUps: readonly StatusFollowUp[]): string {
  if (!followUps.length) return "";
  return `<section class="results-card" aria-labelledby="results-follow-ups" data-result-follow-ups>
    <h3 id="results-follow-ups" class="text-sm font-semibold text-muted-foreground">Follow-up work</h3>
    <ul class="flex flex-col gap-2" role="list">${followUps.map(followUpRow).join("")}</ul>
  </section>`;
}

function followUpChoice({
  itemId,
  version,
  flow,
}: NonNullable<StatusFollowUp["proposed"]>): string {
  const data = `data-follow-up-item="${esc(itemId)}" data-follow-up-version="${version}"`;
  const go = flow
    ? `<a href="${esc(flowHref(flow))}">${esc(waitText(flow))}</a>`
    : `<button class="btn sm" type="button" data-action="follow-up-start" ${data}>Start</button>`;
  return `<span class="muted">Not started</span><span class="row">${go}<button class="btn sm ghost" type="button" data-action="follow-up-dismiss" ${data}>Dismiss</button></span>`;
}

function followUpRow(entry: StatusFollowUp): string {
  const id = `<span class="lin-id">${esc(entry.identifier)}</span>`;
  if (entry.title === undefined) return `<li class="min-w-0" data-follow-up>${id}</li>`;
  const outside = entry.url ? safeHref(entry.url) : null;
  const href = entry.path
    ? routeHref({ view: "issues", id: entry.identifier })
    : outside
      ? esc(outside)
      : null;
  const external = entry.path ? "" : ' target="_blank" rel="noopener noreferrer"';
  const label = `${id} ${esc(entry.title)}`;
  const link = href ? `<a href="${href}"${external}>${label}</a>` : label;
  if (entry.proposed)
    return `<li class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 [overflow-wrap:anywhere]" data-follow-up data-follow-up-proposed>${link}${followUpChoice(entry.proposed)}</li>`;
  const state = entry.dismissed
    ? `<span class="muted">Dismissed</span>`
    : entry.status
      ? statusGlyph({ state: entry.status.means, label: statusLine(entry.status) })
      : `<span class="muted">${entry.started ? "Handed to Paws" : NOT_HANDED}</span>`;
  const pullUrl = entry.pull ? safeHref(entry.pull.url) : null;
  const pull =
    entry.pull && pullUrl
      ? `<a href="${esc(pullUrl)}" target="_blank" rel="noopener noreferrer" data-follow-up-pull><span class="lin-id">#${entry.pull.number}</span></a>${pullPill(entry.pull.state)}${entry.pull.ci ? `<span class="text-sm text-muted-foreground" data-follow-up-ci>${esc(pullCiLine(entry.pull.ci))}</span>` : ""}`
      : "";
  return `<li class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 [overflow-wrap:anywhere]" data-follow-up>${link}${state}${pull}</li>`;
}
