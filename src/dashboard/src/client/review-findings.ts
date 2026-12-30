import type {
  StatusReview,
  StatusReviewFinding,
  StatusReviewRound,
  StatusVerdict,
} from "../contract";
import { checkKey, type CloseoutView, type FindingFiling } from "./closeout";
import { esc } from "./format";

export function earlierRoundsKey(itemId: string, reviewId: string): string {
  return `rounds\n${checkKey(itemId, 1, reviewId)}`;
}

export function findingIssueKey(
  itemId: string,
  reviewId: string,
  finding: Pick<StatusReviewFinding, "location" | "explanation">,
): string {
  return `${itemId}\n${reviewId}\n${finding.location}\n${finding.explanation}`;
}

export function reviewFindingsSection(verdict: StatusVerdict, view: CloseoutView): string {
  const reviews = (verdict.reviews ?? []).filter(
    (review) => (review.rounds.at(-1)?.findings.length ?? 0) > 0,
  );
  if (reviews.length === 0) return "";
  const id = `review-findings-${esc(verdict.itemId)}`;
  return `<section class="closeout-section review-findings" aria-labelledby="${id}"><h2 id="${id}">Review findings</h2>${reviews.map((review) => reviewBlock(verdict.itemId, review, view)).join("")}</section>`;
}

function reviewBlock(itemId: string, review: StatusReview, view: CloseoutView): string {
  const latest = review.rounds.at(-1)!;
  const earlier = review.rounds.slice(0, -1);
  const open = view.open[earlierRoundsKey(itemId, review.id)] === true;
  const panel = `review-rounds-${esc(itemId)}-${esc(review.id)}`;
  const toggle = earlier.length
    ? `<div class="review-earlier"><button type="button" class="btn sm ghost" data-action="review-rounds-toggle" data-item="${esc(itemId)}" data-attempt="1" data-check="${esc(review.id)}" aria-expanded="${open}" aria-controls="${panel}">${open ? "Hide" : "Show"} earlier rounds (${earlier.length})</button>${
        open
          ? `<div id="${panel}" class="review-round-list">${earlier
              .map((round, index) => ({ round, number: index + 1 }))
              .reverse()
              .map(({ round, number }) =>
                roundBlock(round, number, "h4", {
                  itemId,
                  reviewId: review.id,
                  filing: view.filing ?? {},
                }),
              )
              .join("")}</div>`
          : ""
      }</div>`
    : "";
  const at: FindingAt = { itemId, reviewId: review.id, filing: view.filing ?? {} };
  return `<div class="review-block">${roundBlock(latest, review.rounds.length, null, at)}${toggle}</div>`;
}

type FindingAt = { itemId: string; reviewId: string; filing: Record<string, FindingFiling> };

function roundBlock(
  round: StatusReviewRound,
  number: number,
  heading: "h4" | null,
  at: FindingAt,
): string {
  const facts = [
    `Round ${number}`,
    `head ${round.headSha.slice(0, 7)}`,
    round.failOn ? `fails on ${round.failOn} or worse` : null,
  ].filter((fact) => fact !== null);
  const title = heading
    ? `<${heading} class="review-round-title">${esc(facts.join(" · "))}</${heading}>`
    : `<p class="review-round-meta"><code>${esc(at.reviewId)}</code> · ${esc(facts.join(" · "))}</p>`;
  const findings = [
    ...round.findings.map((finding) => findingItem(finding, number, round.failOn, false, at)),
    ...round.fixed.map((finding) => findingItem(finding, number, round.failOn, true, at)),
  ];
  const body = findings.length
    ? `<ul class="review-finding-list">${findings.join("")}</ul>`
    : `<p class="dim">No findings.</p>`;
  return `<div class="review-round">${title}${body}</div>`;
}

function findingItem(
  finding: StatusReviewFinding,
  round: number,
  failOn: StatusReviewRound["failOn"],
  fixed: boolean,
  at: FindingAt,
): string {
  const marks = [
    fixed ? `<span class="pill ok">Fixed since round ${round - 1}</span>` : "",
    finding.blocking
      ? `<span class="pill bad">Blocked${failOn ? ` · threshold ${esc(failOn)}` : ""}</span>`
      : "",
    finding.preExisting && !fixed ? `<span class="pill">Pre-existing, does not block</span>` : "",
    finding.since === "open"
      ? `<span class="pill warn">Still open since round ${round - 1}</span>`
      : "",
    finding.since === "new" ? `<span class="pill">New in round ${round}</span>` : "",
  ].join("");
  const severity =
    finding.severity === "P0" || finding.severity === "P1"
      ? "bad"
      : finding.severity === "P2"
        ? "warn"
        : "";
  const state = fixed
    ? "fixed"
    : finding.blocking
      ? "blocking"
      : finding.preExisting
        ? "pre-existing"
        : "open";
  const file = state === "pre-existing" ? fileIssue(finding, at) : "";
  return `<li class="review-finding finding-${state}"><div class="row wrap"><span class="mono review-severity ${severity}">${esc(finding.severity)}</span><code class="review-location">${esc(finding.location)}</code>${marks}</div><p class="review-explanation">${esc(finding.explanation)}</p><p class="review-evidence"><strong>Evidence:</strong> ${esc(finding.evidence)}</p>${file}</li>`;
}

function fileIssue(finding: StatusReviewFinding, at: FindingAt): string {
  const filing = at.filing[findingIssueKey(at.itemId, at.reviewId, finding)];
  const filed = finding.filed ?? (filing?.state === "filed" ? filing : undefined);
  if (filed) {
    const label = `${filed.url ? "Open" : "Saved as"} ${esc(filed.identifier)}`;
    return `<div class="row wrap review-file">${
      filed.url
        ? `<a class="btn sm" href="${esc(filed.url)}" target="_blank" rel="noopener noreferrer">${label}</a>`
        : `<span class="pill ok">${label}</span>`
    }</div>`;
  }
  const sending = filing?.state === "sending";
  const error =
    filing?.state === "failed"
      ? `<span class="review-file-error" role="alert">${esc(filing.error)}</span>`
      : "";
  return `<div class="row wrap review-file"><button type="button" class="btn sm" data-action="file-finding-issue" data-item="${esc(at.itemId)}" data-attempt="1" data-check="${esc(at.reviewId)}" data-location="${esc(finding.location)}" data-explanation="${esc(finding.explanation)}"${sending ? " disabled" : ""}>${sending ? "Saving…" : "Save as follow-up"}</button>${error}</div>`;
}

export function issueMatchSection(match: StatusVerdict["issueMatch"]): string {
  if (!match) return "";
  const points = match.points
    .map((point) => {
      const button = (decision: string, label: string) =>
        `<button type="button" class="btn sm" data-action="acceptance" data-work="${esc(match.itemId)}" data-review="${esc(match.review)}" data-point="${esc(point.id)}" data-decision="${decision}">${label}</button>`;
      const choice = point.choice;
      const verdict = choice ? "settled" : point.verdict;
      const label = {
        met: "Met",
        missing: "Missing",
        settled: "Settled",
        unclear: "Unclear",
        not_checked: "Not checked",
      }[verdict];
      const detail = choice
        ? `${choice.decision === "counts_as_met" ? "Counts as met" : "Not needed"} · ${choice.by} · ${new Date(choice.at).toLocaleString()}`
        : point.proof || point.reason;
      const actions = choice
        ? button("undo", "Undo")
        : verdict === "missing" || verdict === "unclear"
          ? button("counts_as_met", "Counts as met") + button("not_needed", "Not needed")
          : "";
      return `<li class="review-finding"><div class="row wrap"><span class="pill ${verdict === "met" ? "ok" : verdict === "missing" ? "bad" : verdict === "unclear" ? "warn" : ""}">${label}</span><strong>${esc(point.text)}</strong></div>${detail ? `<p class="review-evidence">${esc(detail)}</p>` : ""}${actions ? `<div class="row wrap review-file">${actions}</div>` : ""}</li>`;
    })
    .join("");
  const extra = match.notAskedFor
    .map(
      (entry) =>
        `<li class="review-finding"><code>${esc(entry.location)}</code> · ${esc(entry.what)}</li>`,
    )
    .join("");
  return `<section class="closeout-section review-findings" aria-label="Issue match"><h2>Issue match</h2>${points ? `<ul class="review-finding-list">${points}</ul>` : '<p class="dim">No acceptance points.</p>'}${extra ? `<h3>Not asked for</h3><ul class="review-finding-list">${extra}</ul>` : ""}</section>`;
}
