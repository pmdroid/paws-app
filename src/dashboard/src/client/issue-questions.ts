import type { StatusQuestion } from "../contract";
import { ChevronDown, CornerDownLeft } from "lucide-react";
import { reviewDecision } from "./review-decision";
import { issueIcon } from "./issue-icons";
import { pruneTextDrafts } from "./draft-store";
import { esc, linkList, plainTask } from "./format";
import { detailGlyph } from "./issue-detail";
import {
  linkAskCard,
  linkAskDraft,
  linkAskLimitRows,
  linkAskSent,
  setLinkAskDraft,
} from "./link-ask";
import {
  forgetQuestionAnswerSent,
  questionAnswerDraft,
  questionAnswerLocked,
  questionAnswerMessage,
  questionChoice,
  rememberQuestionGroupTarget,
  rememberQuestionTarget,
  sentReplies,
  setQuestionAnswerDraft,
  setQuestionChoice,
  type SentReply,
} from "./question-answer";

export interface IssueQuestionsOptions {
  /* Why: What people call the tracker the work came from, or null for work with no issue. */
  tracker: string | null;
  inline?: boolean;
  transcript?: boolean;
  open?: readonly StatusQuestion[];
}

/* Invariant: A question this page showed that closed before the person's typed reply was sent. */
interface Closed {
  id: string;
  title: string;
  draft: string;
}

const shown = new Map<string, Map<string, string>>();
/* Invariant: Replies kept after their question closed elsewhere, by item, until dismissed. */
const closed = new Map<string, Closed[]>();

export function uniqueQuestions(questions: readonly StatusQuestion[]): StatusQuestion[] {
  const seen = new Set<string>();
  return questions.filter((question) => {
    if (seen.has(question.id)) return false;
    seen.add(question.id);
    return true;
  });
}

export function trackQuestions(
  itemId: string,
  questions: readonly StatusQuestion[],
  open: readonly StatusQuestion[],
): void {
  const before = shown.get(itemId);
  const still = new Set(open.map((question) => question.id));
  const now = new Map(questions.map((question) => [question.id, question.title]));
  for (const [id, title] of before ?? []) if (still.has(id) && !now.has(id)) now.set(id, title);
  shown.set(itemId, now);
  if (!before) return;
  for (const [id, title] of before) {
    if (still.has(id) || now.has(id)) continue;
    const draft = (linkAskDraft(id) || questionAnswerDraft(id)).trim();
    const ours = linkAskSent(id) || questionAnswerLocked(id);
    setLinkAskDraft(id, null);
    setQuestionAnswerDraft(id, null);
    setQuestionChoice(id, null);
    if (ours || !draft) continue;
    closed.set(itemId, [
      ...(closed.get(itemId) ?? []).filter((entry) => entry.id !== id),
      {
        id,
        title,
        draft,
      },
    ]);
  }
}

export function dismissClosedQuestion(itemId: string, questionId: string): void {
  forgetQuestionAnswerSent(questionId);
  const left = (closed.get(itemId) ?? []).filter((entry) => entry.id !== questionId);
  if (left.length) closed.set(itemId, left);
  else closed.delete(itemId);
}

function closedNotice(itemId: string, entry: Closed, tracker: string | null): string {
  const where = tracker
    ? `It was answered elsewhere, such as in ${esc(tracker)}, or the agent moved on.`
    : "It was answered elsewhere, or the agent moved on.";
  return `<section class="issue-line-section issue-question-closed" data-closed-question="${esc(entry.id)}" role="status"><h2>${esc(entry.title)}</h2><p>This question closed before your reply was sent. ${where} Your reply was not sent:</p><blockquote class="issue-question-draft">${esc(entry.draft)}</blockquote><div class="row wrap"><button class="btn" type="button" data-dismiss-closed-question="${esc(entry.id)}" data-item="${esc(itemId)}">Dismiss</button></div></section>`;
}

/* Invariant: The typed replies kept under `itemId` from questions that closed before they were sent. */
export function closedQuestionNotices(itemId: string, tracker: string | null): string {
  return (closed.get(itemId) ?? []).map((entry) => closedNotice(itemId, entry, tracker)).join("");
}

/* Invariant: A reply this tab sent that its question has since taken, shown until dismissed. */
export function sentReplyNotice(itemId: string, reply: SentReply, lead: string): string {
  return `<section class="issue-line-section issue-question-replied" data-closed-question="${esc(reply.questionId)}" data-replied-question="${esc(reply.questionId)}" role="status"><h2>${esc(plainTask(reply.title))}</h2><p>${esc(lead)}</p><blockquote class="issue-question-draft">${esc(reply.answer)}</blockquote><div class="row wrap"><button class="btn" type="button" data-dismiss-closed-question="${esc(reply.questionId)}" data-item="${esc(itemId)}">Dismiss</button></div></section>`;
}

export function questionOptions(question: StatusQuestion, disabled: string): string {
  return question.options
    .map((option, index) => {
      const selected = index === question.recommendedOption ? " sel" : "";
      const rec =
        index === question.recommendedOption
          ? '<span class="rec tag lin">agent recommends</span>'
          : "";
      return question.answerable
        ? `<button class="opt btn${selected}" type="submit" name="option" value="${esc(option)}"${disabled}><span class="mono dim">${index + 1}</span>${esc(option)}${rec}</button>`
        : `<div class="opt static${selected}"><span class="mono dim">${index + 1}</span>${esc(option)}${rec}</div>`;
    })
    .join("");
}

function questionParts(question: StatusQuestion) {
  const title = plainTask(question.title).trim();
  const body = plainTask(question.body).trim();
  // Why: Agents may repeat the prompt in both fields and append an explanation to the title.
  // Invariant: A second question in the title must remain visible.
  const prompt = !title || (!/[?？]/u.test(title) && /[?？]/u.test(body)) ? body : title;
  const split = prompt.match(/^([^?？]+[?？])\s+([^?？\s][^?？]*)$/u);
  const heading = split?.[1] ?? prompt;
  const notes = new Set([split?.[2] ?? "", title, body, plainTask(question.context ?? "").trim()]);
  notes.delete(heading);
  notes.delete(prompt);
  const paragraphs = [...notes]
    .filter(Boolean)
    .map((line) => `<p class="issue-ask-reason">${esc(line)}</p>`)
    .join("");
  const context = paragraphs
    ? `<details class="issue-ask-background" data-question-context="${esc(question.id)}"><summary id="question-context-${esc(question.id)}">${issueIcon(ChevronDown)}Agent context</summary>${paragraphs}</details>`
    : "";
  return { heading: esc(heading), context };
}

function staticQuestion(question: StatusQuestion): string {
  const id = esc(question.id);
  const { heading, context } = questionParts(question);
  const options = questionOptions(question, "");
  const links = question.links.length
    ? `<div class="row wrap">${linkList(question.links)}</div>`
    : '<p class="muted">Answer in the source conversation to continue.</p>';
  return `<section class="issue-ask" id="question-${id}" aria-labelledby="question-title-${id}" data-question="${id}"><h2 class="issue-ask-prompt" id="question-title-${id}">${heading}</h2>${options ? `<div class="opts">${options}</div>` : ""}${context}${links}</section>`;
}

// Why: An empty radio value selects Other. Only an untouched form should default to the recommendation.
function choice(question: StatusQuestion, inline: boolean): string | undefined {
  const picked = questionChoice(question.id);
  if (!inline || picked !== undefined) return picked;
  if (questionAnswerDraft(question.id)) return "";
  return question.recommendedOption === null
    ? undefined
    : question.options[question.recommendedOption];
}

function radios(question: StatusQuestion, disabled: string, inline: boolean): string {
  const picked = choice(question, inline);
  const options = question.options
    .map(
      (option, index) =>
        `<label><input type="radio" name="option-${esc(question.id)}" value="${esc(option)}"${picked === option ? ' checked=""' : ""}${disabled}>${esc(option)}${index === question.recommendedOption ? '<small class="issue-ask-rec">Recommended</small>' : ""}</label>`,
    )
    .join("");
  if (!inline) return options;
  return `${options}<label><input type="radio" name="option-${esc(question.id)}" value="" data-custom-answer${picked === "" ? ' checked=""' : ""}${disabled}>Other…</label>`;
}

function answered(question: StatusQuestion, inline: boolean): boolean {
  return (
    (question.options.length > 0 && Boolean(choice(question, inline))) ||
    questionAnswerDraft(question.id).trim() !== ""
  );
}

function askForm(
  questions: readonly StatusQuestion[],
  tracker: string | null,
  inline: boolean,
): string {
  for (const question of questions) rememberQuestionTarget(question);
  const group = questions.length > 1;
  const key = group ? questions.map((question) => question.id).join(" ") : questions[0]!.id;
  if (group) rememberQuestionGroupTarget(key, questions);
  const locked = questions.every((question) => questionAnswerLocked(question.id));
  const lock = (question: StatusQuestion) =>
    locked || questionAnswerLocked(question.id) ? ' disabled=""' : "";
  const first = questions[0]!;
  const id = esc(first.id);
  const choices = questions.some((question) => question.options.length > 0);
  const parts = questionParts(first);
  const heading = group
    ? `<h2 class="issue-ask-prompt" id="question-title-${id}">The agent has ${questions.length} questions</h2><p class="issue-ask-reason">Answer ${questions.length === 2 ? "both" : "all"} questions to resume.</p>`
    : `<h2 class="issue-ask-prompt" id="question-title-${id}">${parts.heading}</h2>`;
  const sets = group
    ? questions
        .map((question, index) => {
          const item = questionParts(question);
          const ownDraft = questionAnswerDraft(question.id);
          const typed = `<textarea name="answer-${esc(question.id)}" data-question-draft="${esc(question.id)}" rows="2" maxlength="10000" aria-label="Answer to question ${index + 1}" placeholder="Type your answer…"${lock(question)}>${esc(ownDraft)}</textarea>${ownDraft ? `<button class="btn" type="button" data-discard-question-answer="${esc(question.id)}">Discard draft</button>` : ""}`;
          const own = question.options.length
            ? radios(question, lock(question), inline) +
              (inline ? `<div class="issue-custom-answer">${typed}</div>` : "")
            : typed;
          return `<fieldset id="question-${esc(question.id)}" data-question="${esc(question.id)}"${lock(question)}><legend>${index + 1}. ${item.heading}</legend>${own}${item.context}</fieldset>`;
        })
        .join("")
    : first.options.length
      ? `<fieldset data-question="${id}"${lock(first)}><legend class="sr-only">Choices</legend>${radios(first, lock(first), inline)}</fieldset>`
      : "";
  const shared = questionAnswerDraft(key);
  const ready = group
    ? questions.every((question) => questionAnswerLocked(question.id) || answered(question, inline))
    : answered(first, inline) || shared.trim() !== "";
  const custom = inline && !group && choices && choice(first, inline) === "";
  const context = choices && !custom;
  const placeholder = context ? "Add context for the agent (optional)…" : "Type your answer…";
  const discard = shared
    ? `<button class="btn" type="button" data-discard-question-answer="${esc(key)}">Discard draft</button>`
    : "";
  const input = `<textarea name="answer" rows="2" maxlength="10000" aria-label="${context ? "Context for the agent" : "Your answer"}" placeholder="${placeholder}"${locked ? ' disabled=""' : ""}>${esc(shared)}</textarea>`;
  const extra =
    inline && choices
      ? `<details class="issue-ask-context"${shared || custom ? " open" : ""}><summary>Add a note</summary>${input}</details>`
      : input;
  const submit = inline ? `Submit answer${issueIcon(CornerDownLeft)}` : "Reply and resume";
  const box = `<div class="issue-ask-box">${extra}<button class="btn primary" type="submit"${locked || !ready ? ' disabled=""' : ""}>${submit}</button>${discard}</div>`;
  const links = questions.flatMap((question) => question.links);
  const note =
    tracker && links.length
      ? `<small class="issue-ask-note">Answering here also posts your answer in ${esc(tracker)}.</small>`
      : "";
  const attr = group ? `data-question-group="${esc(key)}"` : `data-question-answer="${id}"`;
  return `<form class="issue-ask question-answer" id="${group ? "questions" : `question-${id}`}" aria-labelledby="question-title-${id}" ${attr}>${heading}${sets}${group ? "" : parts.context}${box}<small class="issue-ask-status" role="status">${esc(questionAnswerMessage(key))}</small>${note}${links.length ? `<div class="row wrap issue-ask-links">${linkList(links)}</div>` : ""}</form>`;
}

export function issueLimits(questions: readonly StatusQuestion[]): string {
  const ask = questions.find(
    (question) => question.linkAsk?.spend || question.linkAsk?.rounds,
  )?.linkAsk;
  const rows = ask ? linkAskLimitRows(ask) : [];
  if (!rows.length) return "";
  return `<section class="issue-limits" aria-labelledby="issue-limits-heading"><h2 id="issue-limits-heading">Issue limits</h2>${rows
    .map(
      (row) =>
        `<div class="issue-limit" data-limit="${row.limit}"${row.reached ? ' data-reached=""' : ""}>${row.reached ? detailGlyph("awaiting_input") : ""}<span>${esc(row.label)}</span><span class="issue-limit-value">${esc(row.value)}</span></div>`,
    )
    .join("")}</section>`;
}

/* Invariant: Every pending question and decision for the issue, once each, with what each reply authorizes, plus replies kept from questions that closed before they were sent. */
export function issueQuestions(
  itemId: string,
  questions: readonly StatusQuestion[],
  options: IssueQuestionsOptions,
): string {
  const asked = uniqueQuestions(questions);
  const open = options.open ?? asked;
  trackQuestions(itemId, asked, open);
  const stillOpen = new Set([...open, ...asked].map((question) => question.id));
  pruneTextDrafts("answer", itemId, (targetId) =>
    targetId.includes(" ")
      ? targetId.split(" ").every((part) => stillOpen.has(part))
      : stillOpen.has(targetId),
  );
  const linkAskIds = new Set(
    [...open, ...asked].filter((question) => question.linkAsk).map((question) => question.id),
  );
  pruneTextDrafts("link-ask", itemId, (targetId) => linkAskIds.has(targetId));
  const plain = asked.filter((question) => !question.linkAsk);
  const answerable = plain.filter((question) => question.answerable);
  const card = { sourceless: options.tracker === null };
  const decisions = asked
    .filter((question) => question.linkAsk)
    .map((question) => {
      const ask = question.linkAsk!;
      return options.transcript && ask.kind === "rounds" && ask.rounds
        ? reviewDecision(question, ask.rounds, card)
        : linkAskCard(question, card);
    })
    .join("");
  const cards = `${decisions}${answerable.length ? askForm(answerable, options.tracker, options.inline === true) : ""}${plain
    .filter((question) => !question.answerable)
    .map(staticQuestion)
    .join("")}`;
  const openIds = new Set(open.map((question) => question.id));
  const delivery = asked
    .map((question) =>
      question.undeliveredTo
        ? `<p class="issue-ask-note">Not delivered to ${esc(question.undeliveredTo)}${asked.length > 1 ? ` · ${esc(plainTask(question.title))}` : ""}</p>`
        : "",
    )
    .join("");
  const notices = `${delivery}${closedQuestionNotices(itemId, options.tracker)}${sentReplies(
    itemId,
    openIds,
  )
    .map((reply) => sentReplyNotice(itemId, reply, "Your reply was sent:"))
    .join("")}`;
  return cards || notices
    ? `<section id="issue-questions" aria-label="Decisions needed">${notices}${cards}</section>`
    : "";
}
