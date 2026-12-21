import type { StatusQuestion, StatusSplit, StatusSplitChild, StatusSplitDraft } from "../contract";
import { esc, itemLabel, safeHref } from "./format";
import {
  questionAnswerDraft,
  questionAnswerLocked,
  questionAnswerMessage,
} from "./question-answer";
import { routeHref } from "./route";

/** The issue page's anchor for the split card. */
export const SPLIT_ANCHOR = "issue-split";

const KEEP_OPTION = "Keep as one issue";

/** The draft each split card shows, by split id. Previewing a draft changes nothing stored. */
const selected = new Map<string, number>();

export function selectSplitDraft(splitId: string, index: number): void {
  if (Number.isInteger(index) && index >= 0) selected.set(splitId, index);
}

export function selectedSplitDraft(split: StatusSplit): number {
  const index = selected.get(split.id) ?? 0;
  return index < split.drafts.length ? index : 0;
}

export interface SplitCardInput {
  split: StatusSplit;
  /** The issue's identifier, such as ENG-12. */
  identifier: string;
  /** The open split question, when the item still waits for it. */
  question?: StatusQuestion;
  /** Whether the issue has a Linear source that can file sub-issues. */
  linear: boolean;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * The split card on the parent issue: the proposal's drafts with one selected in full, what
 * happened to the decision, the filed children, and the decision form while the split
 * question is open. Answers go through the existing question answer path.
 */
export function splitCard(input: SplitCardInput): string {
  const { split } = input;
  const count = split.drafts.length;
  const pending = split.status === "asked" && !split.stale && input.question !== undefined;
  const heading = pending
    ? "Review the proposed split"
    : split.status === "rejected"
      ? "Kept as one issue"
      : split.status === "edited"
        ? "Revised split requested"
        : split.status === "asked"
          ? "Proposed split"
          : split.closedAt !== null
            ? `Split into ${plural(count, "sub-issue")}, all merged`
            : split.filedAt !== null
              ? `Split into ${plural(count, "sub-issue")}`
              : `Filing ${plural(count, "sub-issue")}`;
  const compact = split.status === "rejected" || split.status === "edited";
  const body = compact
    ? ""
    : `${draftChips(split)}${draftDetail(split, selectedSplitDraft(split))}${childrenList(split)}`;
  const form = pending ? decisionForm(input) : "";
  return `<section id="${SPLIT_ANCHOR}" class="issue-line-section issue-split" aria-labelledby="${SPLIT_ANCHOR}-heading" data-split="${esc(split.id)}" data-split-status="${split.status}${split.stale ? "-stale" : ""}"><h2 id="${SPLIT_ANCHOR}-heading">${esc(heading)}</h2><p class="issue-split-lede">${esc(lede(input))}</p>${body}${form}</section>`;
}

function lede(input: SplitCardInput): string {
  const { split, identifier } = input;
  const count = split.drafts.length;
  const revision = split.revision > 1 ? ` This is revision ${split.revision}.` : "";
  const order = orderLine(split);
  switch (split.status) {
    case "asked":
      if (split.stale || input.question === undefined)
        return `The agent proposed ${plural(count, "sub-issue")}, but ${identifier} no longer waits for this decision, so it cannot be decided here. Nothing was filed.`;
      return `The agent proposes splitting ${identifier} into ${plural(count, "sub-issue")}.${revision} Previewing the drafts creates nothing.${order}`;
    case "rejected":
      return `The split of ${identifier} into ${plural(count, "sub-issue")} was declined. The agent went back to the work as one pull request. Nothing was filed.`;
    case "edited":
      return `Feedback on the ${plural(count, "proposed sub-issue")} went to the agent. It can propose a revised split or go on with the work as one issue. Nothing was filed.`;
    case "approved":
    case "auto": {
      const by =
        split.status === "auto"
          ? "Paws approved this split automatically, because this workspace has approved enough splits before."
          : "A person approved this split.";
      const filed = split.children.length;
      if (split.closedAt !== null)
        return `${by} Every sub-issue merged, so ${identifier} is complete.`;
      if (split.filedAt === null)
        return `${by} Paws is filing and delegating the ${plural(count, "sub-issue")}; ${identifier} stopped its own work and waits for them.${filed ? ` ${filed} of ${count} filed so far.` : ""}`;
      if (filed < count)
        return `${by} Only ${filed} of ${count} sub-issues were filed. Paws did not file the rest; ${identifier} waits for the filed ones.`;
      return `${by} The sub-issues are delegated to Paws; ${identifier} waits and is complete when every one of them merges.${order}`;
    }
  }
}

/** How the drafts run relative to each other, from their stored order. */
function orderLine(split: StatusSplit): string {
  if (split.drafts.length < 2) return "";
  return split.drafts.some((draft) => draft.waitsFor.length > 0)
    ? " They change the same files, so each waits for the one before it."
    : " They can run in parallel.";
}

function draftChips(split: StatusSplit): string {
  if (split.drafts.length < 2) return "";
  const current = selectedSplitDraft(split);
  return `<div class="closeout-chips issue-split-drafts" role="group" aria-label="Proposed sub-issues">${split.drafts
    .map(
      (draft, index) =>
        `<button type="button" class="closeout-chip" data-action="split-draft" data-split-id="${esc(split.id)}" data-index="${index}" aria-pressed="${index === current}" aria-controls="${SPLIT_ANCHOR}-draft"><span class="mono">${index + 1}</span><span class="issue-split-chip-title">${esc(draft.title)}</span></button>`,
    )
    .join("")}</div>`;
}

function draftDetail(split: StatusSplit, index: number): string {
  const draft = split.drafts[index];
  if (draft === undefined) return "";
  const child = split.children.find((entry) => entry.position === index);
  const facts: [string, string][] = [];
  if (draft.sizeBudget !== undefined)
    facts.push(["Changed-line budget", `Under ${draft.sizeBudget} changed lines`]);
  facts.push(["Dependencies", dependencies(split, draft)]);
  if (child) facts.push(["Filed as", childLink(child)]);
  const text = (label: string, value: string | undefined) =>
    value === undefined ? "" : `<h4>${label}</h4><p>${esc(value)}</p>`;
  const list = (label: string, values: readonly string[] | undefined) =>
    values === undefined || values.length === 0
      ? ""
      : `<h4>${label}</h4><ul>${values.map((value) => `<li>${esc(value)}</li>`).join("")}</ul>`;
  return `<article id="${SPLIT_ANCHOR}-draft" class="issue-split-draft" aria-label="Sub-issue ${index + 1}"><h3><span class="mono">${index + 1}.</span> ${esc(draft.title)}</h3><dl class="issue-split-facts">${facts
    .map(([label, value]) => `<div><dt>${label}</dt><dd>${value}</dd></div>`)
    .join(
      "",
    )}</dl>${text("Problem", draft.problem)}${text("Evidence", draft.evidence)}${list("Changes", draft.change)}${text("Hard cases", draft.hardCases)}${list("Acceptance criteria", draft.acceptance)}${text("Leave alone", draft.leaveAlone)}${text("Other notes", draft.other)}</article>`;
}

function dependencies(split: StatusSplit, draft: StatusSplitDraft): string {
  const waits = draft.waitsFor.flatMap((position) => {
    const before = split.drafts[position];
    return before ? [`${position + 1}. ${before.title}`] : [];
  });
  if (waits.length) return esc(`Waits for ${waits.join(", ")} to merge`);
  return split.drafts.length > 1 ? "None; starts in parallel" : "None";
}

function childHref(child: StatusSplitChild): { href: string; external: boolean } | null {
  if (child.path) {
    const id = decodeURIComponent(child.path.split("/").pop() ?? "");
    if (id) return { href: routeHref({ view: "issues", id }), external: false };
  }
  const url = child.url ? safeHref(child.url) : null;
  return url ? { href: url, external: true } : null;
}

function childLink(child: StatusSplitChild): string {
  const label = `<span class="lin-id">${esc(child.identifier)}</span>`;
  const target = childHref(child);
  if (!target) return label;
  const external = target.external ? ' target="_blank" rel="noopener noreferrer"' : "";
  return `<a href="${esc(target.href)}"${external}>${label}</a>`;
}

function childrenList(split: StatusSplit): string {
  if (split.children.length === 0) return "";
  const rows = split.drafts.map((draft, index) => {
    const child = split.children.find((entry) => entry.position === index);
    const state = child
      ? child.merged
        ? "Merged"
        : child.state
          ? itemLabel(child.state)
          : "Filed"
      : split.filedAt === null
        ? "Not filed yet"
        : "Not filed";
    return `<li data-split-child="${index}">${child ? childLink(child) : `<span class="mono">${index + 1}</span>`}<span class="min-w-0">${esc(draft.title)}</span><span class="issue-meta">${esc(state)}</span></li>`;
  });
  return `<h3 class="issue-split-children-heading">Sub-issues</h3><ul class="issue-split-children" role="list">${rows.join("")}</ul>`;
}

function decisionForm(input: SplitCardInput): string {
  const { split, identifier, linear } = input;
  const question = input.question!;
  const count = split.drafts.length;
  if (!question.answerable)
    return `<p class="muted">Decide this split in the source conversation.</p>${question.links
      .flatMap((link) => {
        const href = safeHref(link.href);
        return href
          ? [
              `<a class="issue-text-action" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(link.label)}</a>`,
            ]
          : [];
      })
      .join("")}`;
  const id = question.id;
  const disabled = questionAnswerLocked(id) ? ' disabled=""' : "";
  const approve = question.options.find((option) => /^split into /i.test(option));
  const keep = question.options.find((option) => option === KEEP_OPTION);
  const canApprove = approve !== undefined && linear;
  const where = linear ? ` in Linear under ${identifier}, each blocking it,` : "";
  const explain = [
    canApprove
      ? `<b>Approve</b> files ${plural(count, "sub-issue")}${where} and delegates each to Paws. ${identifier} stops its own work, waits for them, and is complete when every one of them merges.`
      : "No connected issue source can file sub-issues for this issue, so the split cannot be approved here.",
    keep ? `<b>Keep as one issue</b> sends the agent back to the work as one pull request.` : "",
    "<b>Send feedback</b> passes your note to the agent, which can propose a revised split.",
  ]
    .filter(Boolean)
    .join(" ");
  const buttons = [
    canApprove
      ? `<button class="btn primary" type="submit" name="option" value="${esc(approve)}"${disabled}>Approve split</button>`
      : "",
    keep
      ? `<button class="btn" type="submit" name="option" value="${esc(keep)}"${disabled}>Keep as one issue</button>`
      : "",
  ].join("");
  return `<form class="question-answer issue-split-decision" data-question-answer="${esc(id)}" data-split-feedback=""><p class="muted">${explain}</p>${buttons ? `<div class="row wrap">${buttons}</div>` : ""}<label class="field"><span>Feedback for a revised split</span><textarea name="answer" rows="3" maxlength="10000"${disabled}>${esc(questionAnswerDraft(id))}</textarea></label><div class="row wrap"><button class="btn" type="submit"${disabled}>Send feedback</button></div><p class="muted" role="status">${esc(questionAnswerMessage(id))}</p></form>`;
}

/**
 * Feedback text the split workflow would read as a decision instead of a note: the approve and
 * keep options and their short words. The buttons send those; the feedback field does not.
 */
export function splitDecisionWord(answer: string): boolean {
  return /^(split|approve|reject|keep as one issue|split into \d+ sub-issues?)$/i.test(
    answer.trim().replace(/[.!]$/, ""),
  );
}
