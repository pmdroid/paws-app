import type { StatusQuestion } from "../contract";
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
import { questionOptions } from "./questions";

export interface IssueQuestionsOptions {
  /** Whether the item has a Linear conversation; standalone work has none. */
  linear: boolean;
  /** Work started in Paws with no issue behind it: its starter or an admin decides. */
  sourceless?: boolean;
  /**
   * Every question still open for the item, whichever run it belongs to. A question shown earlier
   * that is no longer here closed. Defaults to the questions shown.
   */
  open?: readonly StatusQuestion[];
}

/** A question this page showed that closed before the person's typed reply was sent. */
interface Closed {
  id: string;
  title: string;
  draft: string;
}

/** The questions each issue page showed on its last paint, by item, with their titles. */
const shown = new Map<string, Map<string, string>>();
/** Replies kept after their question closed elsewhere, by item, until dismissed. */
const closed = new Map<string, Closed[]>();

/** One entry per question, the first kept: a question listed twice is one decision. */
export function uniqueQuestions(questions: readonly StatusQuestion[]): StatusQuestion[] {
  const seen = new Set<string>();
  return questions.filter((question) => {
    if (seen.has(question.id)) return false;
    seen.add(question.id);
    return true;
  });
}

/**
 * Notes questions that left since the last paint. One that left with a typed reply this page did
 * not send was answered elsewhere, such as in Linear, or went stale: keep the reply on the page.
 * `itemId` keys what this page showed: an item's own page uses the item's id.
 */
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

/** Forgets a kept reply, or a sent one, once the person dismissed its note. */
export function dismissClosedQuestion(itemId: string, questionId: string): void {
  forgetQuestionAnswerSent(questionId);
  const left = (closed.get(itemId) ?? []).filter((entry) => entry.id !== questionId);
  if (left.length) closed.set(itemId, left);
  else closed.delete(itemId);
}

function closedNotice(itemId: string, entry: Closed, linear: boolean): string {
  const where = linear
    ? "It was answered elsewhere, such as in Linear, or the agent moved on."
    : "It was answered elsewhere, or the agent moved on.";
  return `<section class="issue-line-section issue-question-closed" data-closed-question="${esc(entry.id)}" role="status"><h2>${esc(entry.title)}</h2><p>This question closed before your reply was sent. ${where} Your reply was not sent:</p><blockquote class="issue-question-draft">${esc(entry.draft)}</blockquote><div class="row wrap"><button class="btn" type="button" data-dismiss-closed-question="${esc(entry.id)}" data-item="${esc(itemId)}">Dismiss</button></div></section>`;
}

/** The typed replies kept under `itemId` from questions that closed before they were sent. */
export function closedQuestionNotices(itemId: string, linear: boolean): string {
  return (closed.get(itemId) ?? []).map((entry) => closedNotice(itemId, entry, linear)).join("");
}

/** A reply this tab sent that its question has since taken, shown until dismissed. */
export function sentReplyNotice(itemId: string, reply: SentReply, lead: string): string {
  return `<section class="issue-line-section issue-question-replied" data-closed-question="${esc(reply.questionId)}" data-replied-question="${esc(reply.questionId)}" role="status"><h2>${esc(plainTask(reply.title))}</h2><p>${esc(lead)}</p><blockquote class="issue-question-draft">${esc(reply.answer)}</blockquote><div class="row wrap"><button class="btn" type="button" data-dismiss-closed-question="${esc(reply.questionId)}" data-item="${esc(itemId)}">Dismiss</button></div></section>`;
}

/** A question that can't be answered on this page: its prompt, read-only choices and where to answer. */
function staticQuestion(question: StatusQuestion): string {
  const id = esc(question.id);
  const body = plainTask(question.body);
  const options = questionOptions(question, "");
  const links = question.links.length
    ? `<div class="row wrap">${linkList(question.links)}</div>`
    : '<p class="muted">Answer in the source conversation to continue.</p>';
  return `<section class="issue-ask" id="question-${id}" aria-labelledby="question-title-${id}" data-question="${id}"><h2 class="issue-ask-prompt" id="question-title-${id}">${esc(plainTask(question.title))}</h2>${body && body !== question.title ? `<p>${esc(body)}</p>` : ""}${question.context ? `<p class="muted">${esc(plainTask(question.context))}</p>` : ""}${options ? `<div class="opts">${options}</div>` : ""}${links}</section>`;
}

/** The question's prompt and the agent's context, as the reason under the heading. */
function reason(question: StatusQuestion): string {
  const body = plainTask(question.body);
  const prompt =
    body && body !== question.title ? `<p class="issue-ask-reason">${esc(body)}</p>` : "";
  const context = question.context
    ? `<p class="issue-ask-reason muted">${esc(plainTask(question.context))}</p>`
    : "";
  return `${prompt}${context}`;
}

/** Each choice as a radio, the one picked kept across repaints; the recommended one says so. */
function radios(question: StatusQuestion, disabled: string): string {
  const picked = questionChoice(question.id);
  return question.options
    .map(
      (option, index) =>
        `<label><input type="radio" name="option-${esc(question.id)}" value="${esc(option)}"${picked === option ? ' checked=""' : ""}${disabled}>${esc(option)}${index === question.recommendedOption ? '<small class="issue-ask-rec">Recommended</small>' : ""}</label>`,
    )
    .join("");
}

/** Whether a question has an answer yet: a picked choice or, with no choices, typed text. */
function answered(question: StatusQuestion): boolean {
  return question.options.length
    ? questionChoice(question.id) !== ""
    : questionAnswerDraft(question.id).trim() !== "";
}

/**
 * The steer-style answer form for the questions answerable here: one question's prompt and
 * reason, or "The agent has N questions" with a numbered fieldset each; the choices as radios, a
 * free-text box and one Reply and resume. Several questions are each answered through the same
 * answer route, one by one.
 */
function askForm(questions: readonly StatusQuestion[], linear: boolean): string {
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
  const heading = group
    ? `<h2 class="issue-ask-prompt" id="question-title-${id}">The agent has ${questions.length} questions</h2><p class="issue-ask-reason">Answer ${questions.length === 2 ? "both" : "all"} questions to resume.</p>`
    : `<h2 class="issue-ask-prompt" id="question-title-${id}">${esc(plainTask(first.title))}</h2>${reason(first)}`;
  const sets = group
    ? questions
        .map((question, index) => {
          const ownDraft = questionAnswerDraft(question.id);
          const own = question.options.length
            ? radios(question, lock(question))
            : `<textarea name="answer-${esc(question.id)}" data-question-draft="${esc(question.id)}" rows="2" maxlength="10000" aria-label="Answer to question ${index + 1}" placeholder="Type your answer…"${lock(question)}>${esc(ownDraft)}</textarea>${ownDraft ? `<button class="btn" type="button" data-discard-question-answer="${esc(question.id)}">Discard draft</button>` : ""}`;
          return `<fieldset id="question-${esc(question.id)}" data-question="${esc(question.id)}"${lock(question)}><legend>${index + 1}. ${esc(plainTask(question.title))}</legend>${reason(question)}${own}</fieldset>`;
        })
        .join("")
    : first.options.length
      ? `<fieldset data-question="${id}"${lock(first)}><legend class="sr-only">Choices</legend>${radios(first, lock(first))}</fieldset>`
      : "";
  const shared = questionAnswerDraft(key);
  const ready = group
    ? questions.every((question) => questionAnswerLocked(question.id) || answered(question))
    : answered(first) || shared.trim() !== "";
  const placeholder = choices ? "Add context for the agent (optional)…" : "Type your answer…";
  const discard = shared
    ? `<button class="btn" type="button" data-discard-question-answer="${esc(key)}">Discard draft</button>`
    : "";
  const box = `<div class="issue-ask-box"><textarea name="answer" rows="2" maxlength="10000" aria-label="${choices ? "Context for the agent" : "Your answer"}" placeholder="${placeholder}"${locked ? ' disabled=""' : ""}>${esc(shared)}</textarea><button class="btn primary" type="submit"${locked || !ready ? ' disabled=""' : ""}>Reply and resume</button>${discard}</div>`;
  const links = questions.flatMap((question) => question.links);
  const note =
    linear && links.length
      ? '<small class="issue-ask-note">Answering here also posts your answer in Linear.</small>'
      : "";
  const attr = group ? `data-question-group="${esc(key)}"` : `data-question-answer="${id}"`;
  return `<form class="issue-ask question-answer" id="${group ? "questions" : `question-${id}`}" aria-labelledby="question-title-${id}" ${attr}>${heading}${sets}${box}<small class="issue-ask-status" role="status">${esc(questionAnswerMessage(key))}</small>${note}${links.length ? `<div class="row wrap issue-ask-links">${linkList(links)}</div>` : ""}</form>`;
}

/** The rail's Issue limits: used against configured for the open limit decision, if any. */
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

/**
 * Every pending question and decision for the issue, once each, with what each reply authorizes,
 * plus replies kept from questions that closed before they were sent.
 */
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
  const decisions = asked
    .filter((question) => question.linkAsk)
    .map((question) =>
      linkAskCard(question, { linear: options.linear, sourceless: options.sourceless ?? false }),
    )
    .join("");
  const cards = `${decisions}${answerable.length ? askForm(answerable, options.linear) : ""}${plain
    .filter((question) => !question.answerable)
    .map(staticQuestion)
    .join("")}`;
  const openIds = new Set(open.map((question) => question.id));
  const notices = `${closedQuestionNotices(itemId, options.linear)}${sentReplies(itemId, openIds)
    .map((reply) => sentReplyNotice(itemId, reply, "Your reply was sent:"))
    .join("")}`;
  return cards || notices
    ? `<section id="issue-questions" aria-label="Decisions needed">${notices}${cards}</section>`
    : "";
}
