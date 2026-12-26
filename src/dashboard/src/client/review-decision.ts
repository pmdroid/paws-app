import { ArrowUpRight, CircleDot, GitPullRequest, TriangleAlert, X } from "lucide-react";
import type { StatusQuestion, StatusReviewRounds } from "../contract";
import { esc } from "./format";
import { issueIcon } from "./issue-icons";
import {
  decisionScope,
  limitChoices,
  linkAskDraft,
  linkAskLocked,
  linkAskMessage,
  rememberLinkAskTarget,
  type LinkAskCardOptions,
} from "./link-ask";

function count(n: number, noun: string) {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

function findingsList({ open }: StatusReviewRounds): string {
  const levels = [...new Set(open.map(({ severity }) => severity))].sort();
  const filters = ["", ...levels]
    .map((priority) => {
      const size = priority
        ? open.filter(({ severity }) => severity === priority).length
        : open.length;
      return `<button type="button" class="issue-link-button" data-priority="${esc(priority)}" aria-pressed="${!priority}">${esc(priority || "All")} <span>${size}</span></button>`;
    })
    .join("");
  const entries = open.map(({ severity, location, sentence, bugClass }) => {
    const description = sentence?.trim() || (bugClass === "unclassified" ? "" : bugClass);
    return `<div data-finding="${esc(severity)}"><b>${esc(severity)}</b><div>${esc(description)}<code>${esc(location)}</code></div></div>`;
  });
  return `<div class="review-priority" role="group" aria-label="Filter by priority">${filters}</div>${entries.join("")}`;
}

function historyList(review: StatusReviewRounds, scope: string): string {
  const history = review.rounds
    .map((round, i) => {
      const size = [
        round.lines === undefined ? "" : count(round.lines, "line"),
        round.files === undefined ? "" : count(round.files, "file"),
      ]
        .filter(Boolean)
        .join(" across ");
      return `<div><b>Round ${i + 1}</b><code>${esc(round.head.slice(0, 7))}</code><p>${size ? size + " · " : ""}${count(round.findings, "finding")}</p></div>`;
    })
    .reverse()
    .join("");
  const findings = review.open.length
    ? `<button type="button" class="btn" data-review-open="findings">View ${count(review.open.length, "finding")}</button>`
    : "";
  return `<div class="review-round-history">${history}<small class="issue-decision-who">${scope}</small>${findings}</div>`;
}

function reviewModal(type: string, title: string, content: string): string {
  return `<dialog class="review-dialog" aria-label="${title}" data-review-dialog="${type}"><div><header><h2>${title}</h2><button type="button" class="btn" data-variant="ghost" data-review-close aria-label="Close">${issueIcon(X)}</button></header><div class="review-body">${content}</div></div></dialog>`;
}

function reviewLinks(review: StatusReviewRounds, scope: string): string {
  const findings = review.open.length
    ? `<button type="button" class="issue-link-button" data-review-open="findings" aria-haspopup="dialog">${issueIcon(TriangleAlert)}${count(review.open.length, "open finding")}${issueIcon(ArrowUpRight)}</button>`
    : "";
  const rounds = `<button type="button" class="issue-link-button" data-review-open="rounds" aria-haspopup="dialog">${issueIcon(GitPullRequest)}${count(review.rounds.length, "review round")}${issueIcon(ArrowUpRight)}</button>`;
  return `<div class="review-links">${findings}${rounds}</div>${findings ? reviewModal("findings", "Open findings", findingsList(review)) : ""}${reviewModal("rounds", "Review rounds", historyList(review, scope))}`;
}

export function reviewDecision(
  question: StatusQuestion,
  review: StatusReviewRounds,
  options: LinkAskCardOptions,
): string {
  rememberLinkAskTarget(question);
  const ask = question.linkAsk!;
  const id = esc(question.id);
  const disabled = linkAskLocked(question.id) ? " disabled" : "";
  const draft = linkAskDraft(question.id);
  const choices = limitChoices(ask);
  const split = choices.some(([name]) => name === "split") && review.recommendSplit;
  const recurring =
    review.bugClass &&
    review.bugClass !== "unclassified" &&
    review.open.some((f) => f.bugClass === review.bugClass)
      ? review.bugClass
      : null;
  const first = review.open
    .toSorted((a, b) => a.severity.localeCompare(b.severity))
    .find((finding) => finding.sentence?.trim())?.sentence;
  const lead = split
    ? `<b>Recommended: split.</b> ${esc(split)}`
    : recurring
      ? `The reviews keep flagging “${esc(recurring)}”.`
      : first
        ? esc(first)
        : `${count(review.rounds.length, "review round")} failed. ${count(review.open.length, "finding")} ${review.open.length === 1 ? "remains" : "remain"} open.`;
  const rethink = choices.some(([name]) => name === "rethink");
  const buttons = choices
    .map(([decision, label], index) => {
      const action =
        decision === "stop" || decision === "rethink"
          ? `type="button" data-review-choose="${decision}"`
          : `type="submit" name="decision" value="${decision}"`;
      const ghost = decision === "stop" ? ' data-variant="ghost"' : "";
      return `<button class="btn${!index && !ghost ? " primary" : ""}" ${action}${ghost}${disabled}>${decision === "rethink" ? "Rethink approach" : esc(label)}</button>`;
    })
    .join("");
  const cancel = `<button class="btn" type="button" data-review-choose=""${disabled}>Cancel</button>`;
  const note = `<textarea id="review-note-${id}" name="note" rows="2" maxlength="10000" aria-label="New approach" placeholder="Suggest another approach (optional)"${disabled}>${esc(draft)}</textarea>`;
  const restart = rethink
    ? `<div data-review-panel="rethink"${draft ? "" : " hidden"}>${note}<div class="issue-decision-actions"><button class="btn primary" type="submit" name="decision" value="rethink"${disabled}>Restart with findings</button>${cancel}</div></div>`
    : "";
  const stop = choices.some(([name]) => name === "stop")
    ? `<div data-review-panel="stop" hidden><b>Stop this run?</b><p>The branch and its changes will remain available.</p><div class="issue-decision-actions"><button class="btn destructive" type="submit" name="decision" value="stop"${disabled}>Stop run</button>${cancel}</div></div>`
    : "";
  return `<section id="review-rounds" class="issue-decision issue-review" aria-labelledby="link-ask-${id}" data-link-ask-kind="rounds">
    <h2 id="link-ask-${id}">${issueIcon(CircleDot)}How should I continue?</h2>
    <p>${lead}</p>${reviewLinks(review, decisionScope(ask, options))}
    <form class="link-ask-form" data-link-ask="${id}" data-review-head="${esc(ask.head)}">
    ${!rethink && draft ? note : ""}
    <div data-review-panel="" class="issue-decision-actions"${draft && rethink ? " hidden" : ""}>${buttons}</div>
    ${restart}${stop}
    <p role="status">${esc(linkAskMessage(question.id))}</p></form>
  </section>`;
}
