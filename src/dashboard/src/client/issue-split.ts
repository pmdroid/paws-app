import type { StatusQuestion, StatusSplit, StatusSplitDraft } from "../contract";
import { esc, safeHref } from "./format";
import { childProgress, splitChildren, splitFamily } from "./issue-split-progress";
import {
  questionAnswerDraft,
  questionAnswerLocked,
  questionAnswerMessage,
  rememberQuestionTarget,
} from "./question-answer";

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
  /** Whether this is native work in Paws that can keep its split children in Paws. */
  native?: boolean;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

const NUMBER_WORDS = [
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
];
const ORDINALS = [
  "first",
  "second",
  "third",
  "fourth",
  "fifth",
  "sixth",
  "seventh",
  "eighth",
  "ninth",
  "tenth",
];

/** "two sub-issues": the count in words up to ten, as the mock writes it. */
const counted = (count: number, word: string) =>
  `${NUMBER_WORDS[count] ?? count} ${word}${count === 1 ? "" : "s"}`;

/** "01": a draft's position as the list shows it. */
const code = (position: number) => String(position + 1).padStart(2, "0");

const ordinal = (position: number) => ORDINALS[position] ?? `issue ${position + 1}`;

const joinAnd = (parts: readonly string[]) =>
  parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;

/** Feedback panels opened with Suggest edits or closed with Cancel, by question id. */
const feedbackOpen = new Map<string, boolean>();

export function openSplitFeedback(questionId: string, open: boolean): void {
  feedbackOpen.set(questionId, open);
}

/** Whether the feedback panel shows: as the person last left it, else when a draft is kept. */
function feedbackShown(questionId: string): boolean {
  return feedbackOpen.get(questionId) ?? questionAnswerDraft(questionId).trim() !== "";
}

/**
 * The split card on the parent issue: the proposal's drafts with one selected in full, what
 * happened to the decision, the filed children, and the decision form while the split
 * question is open. Answers go through the existing question answer path.
 */
export function splitCard(input: SplitCardInput): string {
  const { split, identifier } = input;
  if (splitFamily(split))
    return `<section id="${SPLIT_ANCHOR}" class="issue-family" aria-label="Sub-issues" data-split="${esc(split.id)}" data-split-status="${split.status}">${splitChildren(split, identifier, input.linear)}</section>`;
  const count = split.drafts.length;
  const pending = split.status === "asked" && !split.stale && input.question !== undefined;
  if (pending) rememberQuestionTarget({ ...input.question!, revision: split.revision });
  const heading = pending
    ? "Review the proposed split"
    : split.status === "rejected"
      ? `Keeping ${identifier} as one issue`
      : split.status === "edited"
        ? "Feedback sent"
        : split.status === "asked"
          ? "Proposed split"
          : split.closedAt !== null
            ? `Split into ${plural(count, "sub-issue")}, all merged`
            : split.filedAt !== null
              ? `Split into ${plural(count, "sub-issue")}`
              : `Filing ${plural(count, "sub-issue")}`;
  const body =
    split.status === "edited"
      ? ""
      : `${draftList(split)}${draftDetail(split, selectedSplitDraft(split))}${splitChildren(split, identifier, input.linear)}`;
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
        return `The agent proposed ${counted(count, "sub-issue")}, but ${identifier} no longer waits for this decision, so it cannot be decided here. No sub-issues were created.`;
      return `The agent proposes splitting ${identifier} into ${counted(count, "sub-issue")}.${order}${revision}`;
    case "rejected":
      return "No sub-issues were created. The agent is continuing the work in the original issue.";
    case "edited":
      return "The agent is revising the proposal. No sub-issues were created.";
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
  const count = split.drafts.length;
  if (count < 2) return "";
  if (!split.drafts.some((draft) => draft.waitsFor.length > 0))
    return count === 2 ? " Both changes can run in parallel." : " The changes can run in parallel.";
  const chain = split.drafts.every((draft, index) =>
    index === 0 ? draft.waitsFor.length === 0 : draft.waitsFor.includes(index - 1),
  );
  if (count === 2)
    return " Both changes touch the same files, so the second waits for the first to merge.";
  return chain
    ? " The changes touch the same files, so each waits for the one before it to merge."
    : " Some changes touch the same files, so they wait for the ones before them to merge.";
}

/** Whether a later draft waits for the draft at `position`. */
const runsFirst = (split: StatusSplit, position: number) =>
  split.drafts.some((draft) => draft.waitsFor.includes(position));

const waitsOf = (split: StatusSplit, draft: StatusSplitDraft) =>
  draft.waitsFor.filter((position) => split.drafts[position] !== undefined);

/** The short state a filed sub-issue shows in the list. */
const CHILD_STATES: Partial<Record<string, string>> = {
  merged: "Merged",
  completed: "Merged",
  question: "Needs input",
  blocked: "Waiting",
  waiting: "Waiting",
  failed: "Failed",
  stopped: "Stopped",
  not_filed: "Not filed",
  unseen: "Filed",
};

function listNote(split: StatusSplit, position: number): string {
  const draft = split.drafts[position]!;
  if (split.status === "approved" || split.status === "auto") {
    const kind = childProgress(split, position).kind;
    return CHILD_STATES[kind] ?? "In progress";
  }
  const waits = waitsOf(split, draft);
  if (waits.length) return `After ${waits.map(code).join(", ")}`;
  return runsFirst(split, position) ? "First" : "Parallel";
}

function draftList(split: StatusSplit): string {
  if (split.drafts.length < 2) return "";
  const current = selectedSplitDraft(split);
  return `<div class="issue-split-list" role="group" aria-label="Proposed sub-issues">${split.drafts
    .map((draft, index) => {
      const child = split.children.find((entry) => entry.position === index);
      return `<button type="button" data-action="split-draft" data-split-id="${esc(split.id)}" data-index="${index}" aria-pressed="${index === current}" aria-controls="${SPLIT_ANCHOR}-draft"><code class="mono">${esc(child ? child.identifier : code(index))}</code><span class="issue-split-list-title">${esc(draft.title)}</span><small>${esc(listNote(split, index))}</small></button>`;
    })
    .join("")}</div>`;
}

/** "Draft 1 of 2", the order and the size budget, joined by ideographic spaces as in the mock. */
function draftHeader(split: StatusSplit, draft: StatusSplitDraft, index: number): string {
  const count = split.drafts.length;
  const child = split.children.find((entry) => entry.position === index);
  const waits = waitsOf(split, draft);
  const order = waits.length
    ? `Depends on the ${joinAnd(waits.map(ordinal))} ${waits.length === 1 ? "issue" : "issues"}`
    : count < 2
      ? ""
      : runsFirst(split, index)
        ? "Runs first"
        : "Runs in parallel";
  return [
    child ? child.identifier : `Draft ${index + 1} of ${count}`,
    order,
    draft.sizeBudget === undefined ? "" : `Up to ${draft.sizeBudget} changed lines`,
  ]
    .filter(Boolean)
    .join("\u3000");
}

function draftDetail(split: StatusSplit, index: number): string {
  const draft = split.drafts[index];
  if (draft === undefined) return "";
  const para = (value: string | undefined) => (value === undefined ? "" : `<p>${esc(value)}</p>`);
  const text = (label: string, value: string | undefined) =>
    value === undefined ? "" : `<h4>${label}</h4>${para(value)}`;
  const steps = (label: string, values: readonly string[] | undefined) =>
    values === undefined || values.length === 0
      ? ""
      : `<h4>${label}</h4>${values.map((value) => para(value)).join("")}`;
  const list = (label: string, values: readonly string[]) =>
    values.length === 0
      ? ""
      : `<h4>${label}</h4><ul>${values.map((value) => `<li>${esc(value)}</li>`).join("")}</ul>`;
  return `<div id="${SPLIT_ANCHOR}-draft" class="issue-split-draft" aria-live="polite" aria-label="Sub-issue ${index + 1}"><small>${esc(draftHeader(split, draft, index))}</small><h3>${esc(draft.title)}</h3>${para(draft.problem)}${para(draft.evidence)}${steps("Proposed change", draft.change)}${text("Hard cases", draft.hardCases)}${list("Acceptance criteria", draft.acceptance)}${text("Out of scope", draft.leaveAlone)}${text("Other notes", draft.other)}</div>`;
}

/** "Approving creates both sub-issues in Linear and assigns them to agents. ENG-1 waits for both to merge." */
function approveLine(count: number, identifier: string, linear: boolean): string {
  const where = linear ? " in Linear" : "";
  if (count === 1)
    return `Approving creates the sub-issue${where} and assigns it to an agent. ${identifier} waits for it to merge.`;
  if (count === 2)
    return `Approving creates both sub-issues${where} and assigns them to agents. ${identifier} waits for both to merge.`;
  return `Approving creates all ${counted(count, "sub-issue")}${where} and assigns them to agents. ${identifier} waits for all of them to merge.`;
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
  const locked = questionAnswerLocked(id);
  const disabled = locked ? ' disabled=""' : "";
  const approve = question.options.find((option) => /^split into /i.test(option));
  const keep = question.options.find((option) => option === KEEP_OPTION);
  const native = input.native === true;
  const canApprove = approve !== undefined && (linear || native);
  const explain = canApprove
    ? approveLine(count, identifier, linear)
    : "This split cannot be approved here.";
  const open = feedbackShown(id);
  const draft = questionAnswerDraft(id);
  const sendDisabled = locked || draft.trim() === "" ? ' disabled=""' : "";
  const buttons = [
    canApprove
      ? `<button class="btn primary" type="submit" name="option" value="${esc(approve)}"${disabled}>Approve split</button>`
      : "",
    keep
      ? `<button class="btn" type="submit" name="option" value="${esc(keep)}"${disabled}>Keep as one issue</button>`
      : "",
    `<button class="issue-split-link" type="button" data-action="split-feedback" data-question-id="${esc(id)}" data-open="true"${disabled}>Suggest edits</button>`,
  ].join("");
  return `<form class="question-answer issue-split-decision" data-question-answer="${esc(id)}" data-split-feedback=""><p>${esc(explain)}</p><div class="row wrap issue-split-choices"${open ? " hidden" : ""}>${buttons}</div><div class="issue-split-feedback"${open ? "" : " hidden"}><textarea name="answer" rows="2" maxlength="10000" aria-label="Proposal feedback" placeholder="What should the agent change in these drafts?"${disabled}>${esc(draft)}</textarea><div class="row wrap"><button class="btn" type="submit" data-split-send=""${sendDisabled}>Send feedback</button><button class="btn" type="button" data-action="split-feedback" data-question-id="${esc(id)}" data-open="false"${disabled}>Cancel</button>${draft ? `<button class="btn" type="button" data-discard-question-answer="${esc(id)}">Discard draft</button>` : ""}</div></div><p class="muted" role="status">${esc(questionAnswerMessage(id))}</p></form>`;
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
